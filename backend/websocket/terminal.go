package websocket

import (
	"database/sql"
	"encoding/json"
	"log"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	xssh "golang.org/x/crypto/ssh"

	"mook/database"
	sshx "mook/ssh"
	"mook/utils"
)

var upgrader = websocket.Upgrader{
	ReadBufferSize:  4096,
	WriteBufferSize: 4096,
	CheckOrigin: func(r *http.Request) bool {
		return true // 同源部署；开发模式下允许 Vite 跨源
	},
}

// wsMsg 浏览器 -> 服务端消息
type wsMsg struct {
	Type string `json:"type"` // input | resize
	Data string `json:"data"`
	Cols int    `json:"cols"`
	Rows int    `json:"rows"`
}

// HandleTerminal WebSocket 终端入口：GET /ws/terminal?serverId=1
func HandleTerminal(db *sql.DB, secret string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		serverID, err := strconv.ParseInt(r.URL.Query().Get("serverId"), 10, 64)
		if err != nil {
			http.Error(w, "缺少有效的 serverId", http.StatusBadRequest)
			return
		}
		row, err := database.GetServer(db, serverID)
		if err != nil {
			http.Error(w, "服务器不存在", http.StatusNotFound)
			return
		}
		password, _ := utils.Decrypt(secret, row.PasswordEnc)
		privateKey, _ := utils.Decrypt(secret, row.PrivateKeyEnc)
		if row.AuthType == "password" && password == "" {
			http.Error(w, "该服务器未配置密码", http.StatusBadRequest)
			return
		}
		if row.AuthType == "key" && privateKey == "" {
			http.Error(w, "该服务器未配置私钥", http.StatusBadRequest)
			return
		}

		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer func() {
			conn.Close()
			log.Printf("[ws] 终端已断开：server #%d", serverID)
		}()

		client, err := sshx.Dial(sshx.Config{
			Host:       row.Host,
			Port:       row.Port,
			Username:   row.Username,
			Password:   password,
			PrivateKey: privateKey,
		})
		if err != nil {
			log.Printf("[ws] 终端 SSH 连接失败：server #%d（%v）", serverID, err)
			_ = conn.WriteJSON(map[string]any{"type": "error", "message": "SSH 连接失败：" + err.Error()})
			return
		}
		defer client.Close()
		_ = database.UpdateLastConnected(db, serverID)
		log.Printf("[ws] 终端已连接：server #%d", serverID)

		session, err := client.NewSession()
		if err != nil {
			_ = conn.WriteJSON(map[string]any{"type": "error", "message": "创建会话失败：" + err.Error()})
			return
		}
		defer session.Close()

		// 默认终端尺寸
		cols, rows := 80, 24
		modes := xssh.TerminalModes{
			xssh.ECHO:          1,
			xssh.TTY_OP_ISPEED: 14400,
			xssh.TTY_OP_OSPEED: 14400,
		}
		if err := session.RequestPty("xterm-256color", rows, cols, modes); err != nil {
			_ = conn.WriteJSON(map[string]any{"type": "error", "message": "申请终端失败：" + err.Error()})
			return
		}
		stdin, err := session.StdinPipe()
		if err != nil {
			_ = conn.WriteJSON(map[string]any{"type": "error", "message": "初始化失败：" + err.Error()})
			return
		}
		stdout, err := session.StdoutPipe()
		if err != nil {
			_ = conn.WriteJSON(map[string]any{"type": "error", "message": "初始化失败：" + err.Error()})
			return
		}
		stderr, err := session.StderrPipe()
		if err != nil {
			_ = conn.WriteJSON(map[string]any{"type": "error", "message": "初始化失败：" + err.Error()})
			return
		}
		if err := session.Shell(); err != nil {
			_ = conn.WriteJSON(map[string]any{"type": "error", "message": "启动 Shell 失败：" + err.Error()})
			return
		}

		// WebSocket 写入并发安全
		var writeMu sync.Mutex
		send := func(v any) {
			writeMu.Lock()
			defer writeMu.Unlock()
			_ = conn.WriteJSON(v)
		}

		// 服务端心跳，检测死连接
		go func() {
			ticker := time.NewTicker(30 * time.Second)
			defer ticker.Stop()
			for range ticker.C {
				writeMu.Lock()
				err := conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(10*time.Second))
				writeMu.Unlock()
				if err != nil {
					return
				}
			}
		}()

		// stdin 写入并发安全（浏览器输入与登录后命令可能同时写）
		var stdinMu sync.Mutex
		writeStdin := func(p []byte) {
			stdinMu.Lock()
			defer stdinMu.Unlock()
			_, _ = stdin.Write(p)
		}

		// 登录后命令：等 shell 输出完欢迎信息 / 提示符后自动敲入（如 sudo su -）
		done := make(chan struct{})
		defer close(done)
		activity := make(chan struct{}, 1)
		if row.LoginCommand != "" {
			go runLoginCommand(row.LoginCommand, activity, done, writeStdin)
		}

		// SSH stdout -> 浏览器
		go func() {
			buf := make([]byte, 4096)
			for {
				n, err := stdout.Read(buf)
				if n > 0 {
					select {
					case activity <- struct{}{}:
					default:
					}
					send(map[string]any{"type": "output", "data": string(buf[:n])})
				}
				if err != nil {
					send(map[string]any{"type": "closed", "reason": "SSH 会话已结束"})
					return
				}
			}
		}()
		// SSH stderr -> 浏览器
		go func() {
			buf := make([]byte, 4096)
			for {
				n, err := stderr.Read(buf)
				if n > 0 {
					send(map[string]any{"type": "output", "data": string(buf[:n])})
				}
				if err != nil {
					return
				}
			}
		}()

		// 浏览器 -> SSH（输入 / 调整尺寸）
		conn.SetReadDeadline(time.Now().Add(120 * time.Second))
		conn.SetPongHandler(func(string) error {
			conn.SetReadDeadline(time.Now().Add(120 * time.Second))
			return nil
		})
		for {
			_, data, err := conn.ReadMessage()
			if err != nil {
				break
			}
			var m wsMsg
			if err := json.Unmarshal(data, &m); err != nil {
				continue
			}
			switch m.Type {
			case "input":
				writeStdin([]byte(m.Data))
			case "resize":
				if m.Cols > 0 && m.Rows > 0 {
					_ = session.WindowChange(m.Rows, m.Cols)
				}
			}
		}
	}
}

// 登录后命令的发送时机
const (
	loginCmdFirstOutputWait = 3 * time.Second        // 最多等这么久看到 shell 的第一批输出
	loginCmdQuiet           = 300 * time.Millisecond // 输出安静这么久视为提示符已就绪
	loginCmdMaxWait         = 5 * time.Second        // 输出一直不停时的兜底上限
)

// runLoginCommand 在 shell 就绪后把登录后命令敲进终端（命令 + 回车），每个会话只执行一次。
// 就绪的判断：先等到第一批输出，再等输出安静一小段时间；超时则直接发送。
// 立刻发送也能执行，但回显会出现在欢迎信息和提示符之前，画面错乱。
// 命令内容不写日志。
func runLoginCommand(cmd string, activity <-chan struct{}, done <-chan struct{}, write func([]byte)) {
	first := time.NewTimer(loginCmdFirstOutputWait)
	defer first.Stop()
	select {
	case <-activity:
	case <-first.C:
	case <-done:
		return
	}
	deadline := time.NewTimer(loginCmdMaxWait)
	defer deadline.Stop()
	quiet := time.NewTimer(loginCmdQuiet)
	defer quiet.Stop()
	for {
		select {
		case <-activity:
			quiet.Reset(loginCmdQuiet)
		case <-quiet.C:
			write([]byte(cmd + "\r"))
			return
		case <-deadline.C:
			write([]byte(cmd + "\r"))
			return
		case <-done:
			return
		}
	}
}
