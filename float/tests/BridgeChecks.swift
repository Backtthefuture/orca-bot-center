import Foundation

// Run the real BridgeClient on the main loop without opening a window or
// reading the user's bridge file. The test server rotates its token twice.
func runBridgeChecks() {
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

    func post(_ completion: @escaping () -> Void) {
        client.postJSON(path: "/open-chat", body: ["fixture": true]) { result in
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
                client.startEventStream()
            }
        }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 6) {
        print("Bridge reconnect timed out. Frames", frames, "disconnects", disconnects)
        exit(3)
    }
    RunLoop.main.run()
}
