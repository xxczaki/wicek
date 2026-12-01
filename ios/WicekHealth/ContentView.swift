import SwiftUI

struct ContentView: View {
    let sync: HealthSync

    var body: some View {
        NavigationStack {
            List {
                NavigationLink {
                    HealthSettingsView(sync: sync)
                } label: {
                    Label {
                        Text("Health")
                    } icon: {
                        HealthIcon()
                    }
                }
            }
            .navigationTitle("Wicek")
        }
    }
}

private struct HealthIcon: View {
    var body: some View {
        RoundedRectangle(cornerRadius: 7, style: .continuous)
            .fill(.white)
            .overlay {
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .strokeBorder(.quaternary, lineWidth: 0.5)
            }
            .overlay {
                Image(systemName: "heart.fill")
                    .resizable()
                    .scaledToFit()
                    .frame(width: 18, height: 18)
                    .foregroundStyle(
                        LinearGradient(colors: [.pink, .red], startPoint: .top, endPoint: .bottom)
                    )
            }
            .frame(width: 29, height: 29)
    }
}
