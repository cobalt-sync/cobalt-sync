import CryptoKit
import UIKit
import WebKit
import XCTest

// Only synthetic data under a new per-test directory. The WebKit runner
// cannot read another app's documents or any regular Obsidian vault.
final class PhoneTests: XCTestCase, WKScriptMessageHandlerWithReply {
    private let base = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    private let finished = XCTestExpectation(description: "WebKit sync")
    private var report: String?

    @MainActor
    func testCurrent() async throws {
        // Let the foreground XCTest finish on devices with short auto-lock
        // intervals. This setting only applies while the host is active.
        let priorIdleSetting = UIApplication.shared.isIdleTimerDisabled
        UIApplication.shared.isIdleTimerDisabled = true
        defer { UIApplication.shared.isIdleTimerDisabled = priorIdleSetting }
        let fm = FileManager.default
        try fm.createDirectory(at: base, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: base) }
        if let payload = Bundle(for: PhoneTests.self).url(forResource: "payload", withExtension: nil) {
            let destination = base
            try await Task.detached {
                try Self.prepare(payload, under: destination)
            }.value
        }
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "disk")
        let view = WKWebView(frame: UIScreen.main.bounds, configuration: config)
        let window = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first ?? UIApplication.shared.delegate?.window ?? nil)
        window.addSubview(view)
        defer { view.removeFromSuperview(); config.userContentController.removeScriptMessageHandler(forName: "disk", contentWorld: .page) }
        let url = try XCTUnwrap(Bundle(for: PhoneTests.self).url(forResource: "lab", withExtension: "html"))
        view.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
        await fulfillment(of: [finished], timeout: 300)
        let result = try XCTUnwrap(report)
        print("COBALT_RESULT " + result)
        let artifact = XCTAttachment(string: result)
        artifact.name = "current-iphone"
        artifact.lifetime = .keepAlways
        add(artifact)
    }

    private struct Entry: Decodable {
        let path: String
        let size: Int
    }

    // The packed fixture avoids copying 150,000 Xcode resources. Materialize
    // each file in the temporary test vault before launching the WebKit test.
    nonisolated private static func prepare(_ source: URL, under base: URL) throws {
        let fm = FileManager.default
        for input in try fm.contentsOfDirectory(at: source, includingPropertiesForKeys: nil) where input.lastPathComponent.hasPrefix("stage") {
            let dir = base.appendingPathComponent("payload").appendingPathComponent(input.lastPathComponent)
            try fm.createDirectory(at: dir, withIntermediateDirectories: true)
            for name in ["projection", "fixture.json"] {
                try fm.copyItem(at: input.appendingPathComponent(name), to: dir.appendingPathComponent(name))
            }
            let archive = input.appendingPathComponent("vault.bin")
            guard fm.fileExists(atPath: archive.path) else {
                try fm.copyItem(at: input.appendingPathComponent("active.md"), to: dir.appendingPathComponent("active.md"))
                continue
            }
            let entries = try JSONDecoder().decode([Entry].self, from: Data(contentsOf: input.appendingPathComponent("sizes.json")))
            let available = try base.resourceValues(forKeys: [.volumeAvailableCapacityKey]).volumeAvailableCapacity ?? 0
            guard available > 3_000_000_000 else { throw CocoaError(.fileWriteOutOfSpace) }
            let handle = try FileHandle(forReadingFrom: archive)
            defer { try? handle.close() }
            let vault = dir.appendingPathComponent("vault")
            var created = Set<URL>()
            for entry in entries {
                guard !entry.path.hasPrefix("/"), !entry.path.split(separator: "/").contains(".."), (1...64*1024*1024).contains(entry.size)
                    else { throw CocoaError(.fileReadCorruptFile) }
                let url = vault.appendingPathComponent(entry.path)
                let parent = url.deletingLastPathComponent()
                if created.insert(parent).inserted {
                    try fm.createDirectory(at: parent, withIntermediateDirectories: true)
                }
                try autoreleasepool {
                    guard let data = try handle.read(upToCount: entry.size), data.count == entry.size else { throw CocoaError(.fileReadCorruptFile) }
                    try data.write(to: url, options: .withoutOverwriting)
                }
            }
            guard try handle.read(upToCount: 1) == nil else { throw CocoaError(.fileReadCorruptFile) }
        }
    }

    private func resolve(_ path: String) throws -> URL {
        if path == "/" || path.isEmpty { return base }
        guard !path.hasPrefix("/"), !path.split(separator: "/").contains("..") else { throw CocoaError(.fileReadInvalidFileName) }
        return base.appendingPathComponent(path)
    }

    // Test-only alternative to copying every file into WebKit. Work off
    // the UI thread, keep memory bounded, and return one digest per path.
    nonisolated private static func hashes(_ urls: [URL]) throws -> [String] {
        try urls.map { url in
            try autoreleasepool {
                let file = try FileHandle(forReadingFrom: url)
                defer { try? file.close() }
                var bytes = 0
                var hasher = SHA256()
                while let part = try file.read(upToCount: 128 * 1024), !part.isEmpty {
                    bytes += part.count
                    guard bytes <= 64 * 1024 * 1024 else { throw CocoaError(.fileReadTooLarge) }
                    hasher.update(data: part)
                }
                return Data(hasher.finalize()).base64EncodedString()
            }
        }
    }

    @MainActor
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping (Any?, String?) -> Void) {
        do {
            guard let fields = message.body as? [String: String], let op = fields["op"], let path = fields["path"], let value = fields["value"] else { throw CocoaError(.fileReadCorruptFile) }
            let file = try resolve(path)
            let fm = FileManager.default
            var result: Any = true
            switch op {
            case "hashes":
                let names = try JSONDecoder().decode([String].self, from: Data(value.utf8))
                guard (1...8).contains(names.count), names.allSatisfy({ $0.hasPrefix("payload/stage") && $0.contains("/vault/") }) else {
                    throw CocoaError(.fileReadInvalidFileName)
                }
                let urls = try names.map(resolve)
                Task { @MainActor in
                    do {
                        let hashes = try await Task.detached(priority: .utility) { try Self.hashes(urls) }.value
                        replyHandler(hashes, nil)
                    } catch { replyHandler(nil, error.localizedDescription) }
                }
                return
            case "swapImage":
                // Simulate an offline image replacement that preserves size and mtime.
                let other = try resolve(value)
                guard [file, other].allSatisfy({ $0.pathExtension == "png" && $0.path.contains("/vault/") }) else {
                    throw CocoaError(.fileReadInvalidFileName)
                }
                let attributes = try fm.attributesOfItem(atPath: file.path)
                let data = try Data(contentsOf: other)
                guard let mtime = attributes[.modificationDate] as? Date, (attributes[.size] as? NSNumber)?.intValue == data.count else {
                    throw CocoaError(.fileReadCorruptFile)
                }
                try data.write(to: file, options: .atomic)
                try fm.setAttributes([.modificationDate: mtime], ofItemAtPath: file.path)
            case "progress": print("COBALT_PROGRESS " + value)
            case "done":
                report = value
                finished.fulfill()
            case "failure":
                XCTFail(value)
                finished.fulfill()
            case "exists": result = fm.fileExists(atPath: file.path)
            case "stat":
                if fm.fileExists(atPath: file.path) {
                    let attr = try fm.attributesOfItem(atPath: file.path)
                    result = ["type": (attr[.type] as? FileAttributeType == .typeDirectory) ? "folder" : "file", "size": attr[.size]!, "mtime": (attr[.modificationDate] as! Date).timeIntervalSince1970 * 1000] as [String: Any]
                } else { result = NSNull() }
            case "mkdir": try fm.createDirectory(at: file, withIntermediateDirectories: false)
            case "list":
                var folders: [String] = [], files: [String] = []
                for item in try fm.contentsOfDirectory(at: file, includingPropertiesForKeys: [.isDirectoryKey]) {
                    let name = (path == "/" ? "" : path + "/") + item.lastPathComponent
                    if try item.resourceValues(forKeys: [.isDirectoryKey]).isDirectory == true { folders.append(name) }
                    else { files.append(name) }
                }
                result = ["files": files, "folders": folders]
            case "read": result = try String(contentsOf: file, encoding: .utf8)
            case "binary": result = try Data(contentsOf: file).base64EncodedString()
            case "write": try value.write(to: file, atomically: true, encoding: .utf8)
            case "create", "replace":
                guard let data = Data(base64Encoded: value) else { throw CocoaError(.fileReadCorruptFile) }
                try data.write(to: file, options: op == "create" ? .withoutOverwriting : .atomic)
            case "remove": try fm.removeItem(at: file)
            case "rename": try fm.moveItem(at: file, to: resolve(value))
            default: throw CocoaError(.featureUnsupported)
            }
            replyHandler(result, nil)
        } catch { replyHandler(nil, error.localizedDescription) }
    }
}
