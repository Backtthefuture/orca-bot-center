import Foundation

// Run the real BridgeClient on the main loop without opening a window or
// reading the user's bridge file. The test server rotates its token twice.
func runBridgeChecks() {
    func tasksReply(_ json: String) -> OrcaCommandResult {
        .decode(.success(Data(json.utf8)), for: .tasks)
    }
    let invalid = OrcaCommandResult.failure("指挥台返回了异常结果，请稍后重试")
    precondition(tasksReply(#"{"ok":true,"action":"sidebar.left.toggle"}"#) == invalid)
    precondition(tasksReply(#"{"ok":false,"message":"  "}"#) == invalid)
    precondition(tasksReply("invalid") == invalid)
    precondition(tasksReply(#"{"ok":false,"message":"请先在 Orca 中添加 Git 项目"}"#) ==
                 .failure("请先在 Orca 中添加 Git 项目"))
    precondition(OrcaCommandResult.decode(.failure(URLError(.cannotConnectToHost)), for: .tasks) ==
                 .failure("小窗与 Orca 连接中断，请确认指挥台插件正在运行"))
    precondition(OrcaCommandResult.decode(.failure(URLError(.timedOut)), for: .tasks) ==
                 .failure("Orca 响应超时，请稍后重试"))
    precondition(OrcaCommandResult.decode(.failure(NSError(domain: "BCCBridge", code: 401)), for: .tasks) ==
                 .failure("小窗授权已失效，请从 Orca 重新打开小窗"))
    let discovery = URL(fileURLWithPath: CommandLine.arguments[1])
    let client = BridgeClient(discoveryURL: discovery)
    var frames = [String]()
    var disconnects = 0
    client.onDisconnected = { _ in disconnects += 1 }
    client.onSSEEvent = { event, data in
        precondition(Thread.isMainThread && event == "snapshot")
        frames.append(String(decoding: data, as: UTF8.self))
        if frames.count == 2 {
            precondition(disconnects == 1 && frames == ["1", "2"])
            precondition(client.currentBridge?.token == "third")
            client.stop()
            exit(0)
        }
    }

    func post(_ path: String = "/open-chat", body: [String: Any] = ["fixture": true], _ completion: @escaping () -> Void) {
        client.postJSON(path: path, body: body) { result in
            guard case .success = result else { exit(2) }
            completion()
        }
    }
    post {
        // The file has been removed by the first response. Only reuse works.
        post {
            // The next POST receives 401 and must reread the new file.
            post {
                precondition(client.currentBridge?.token == "second")
                post("/pinned", body: ["kind": "group", "key": "db:g1", "action": "pin"]) {
                    client.runOrcaCommand(.sidebar) { sidebar in
                        precondition(sidebar == .success)
                        client.runOrcaCommand(.tasks) { tasks in
                            precondition(tasks == .success)
                            client.runOrcaCommand(.search) { refused in
                                precondition(refused == .failure("请返回 Orca 工作区"))
                                client.startEventStream()
                            }
                        }
                    }
                }
            }
        }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 6) {
        print("Bridge reconnect timed out. Frames", frames, "disconnects", disconnects)
        exit(3)
    }
    RunLoop.main.run()
}
