import SwiftUI

struct FloatingTabBar: View {
    @Binding var selectedTab: iPhoneTab
    @Namespace private var tabAnimation

    var body: some View {
        HStack(spacing: 4) {
            tabItem(tab: .home, title: "ホーム", systemImage: "house")
            tabItem(tab: .report, title: "レポート", systemImage: "doc.text.magnifyingglass")
            tabItem(tab: .settings, title: "設定", systemImage: "gearshape")
        }
        .padding(.vertical, 8)
        .padding(.horizontal, 10)
        .modifier(LiquidGlassBarBackground())
        .padding(.horizontal, 28)
        .padding(.bottom, 8)
    }

    private func tabItem(tab: iPhoneTab, title: String, systemImage: String) -> some View {
        let isSelected = selectedTab == tab
        return Button {
            withAnimation(.spring(response: 0.35, dampingFraction: 0.72)) {
                selectedTab = tab
            }
        } label: {
            VStack(spacing: 4) {
                Image(systemName: systemImage)
                    .font(.system(size: 20, weight: .medium))
                Text(title)
                    .font(.system(size: 10, weight: isSelected ? .semibold : .regular))
            }
            .foregroundStyle(isSelected ? iPhoneTheme.accentPink : iPhoneTheme.textSecondary)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 8)
            .background {
                if isSelected {
                    Capsule()
                        .fill(Color.white.opacity(0.45))
                        .overlay(
                            Capsule()
                                .strokeBorder(
                                    LinearGradient(
                                        colors: [.white.opacity(0.85), .white.opacity(0.15)],
                                        startPoint: .topLeading,
                                        endPoint: .bottomTrailing
                                    ),
                                    lineWidth: 1
                                )
                        )
                        .shadow(color: .black.opacity(0.06), radius: 6, y: 2)
                        .matchedGeometryEffect(id: "ACTIVE_TAB", in: tabAnimation)
                }
            }
        }
        .buttonStyle(.plain)
    }
}

private struct LiquidGlassBarBackground: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content
                .glassEffect(.regular.interactive(), in: .capsule)
        } else {
            content
                .background(.ultraThinMaterial, in: Capsule())
                .overlay(
                    Capsule()
                        .strokeBorder(
                            LinearGradient(
                                colors: [
                                    .white.opacity(0.85),
                                    .white.opacity(0.2),
                                    .white.opacity(0.55)
                                ],
                                startPoint: .topLeading,
                                endPoint: .bottomTrailing
                            ),
                            lineWidth: 1.2
                        )
                )
                .shadow(color: Color.black.opacity(0.10), radius: 18, x: 0, y: 8)
        }
    }
}

