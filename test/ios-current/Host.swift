import SwiftUI

@main
struct SnapshotLab: App {
    var body: some Scene {
        WindowGroup {
            VStack(alignment: .leading, spacing: 16) {
                Text("Cobalt Sync").font(.title.bold())
                Text("Preparing a temporary vault for the device test.")
            }.padding()
        }
    }
}
