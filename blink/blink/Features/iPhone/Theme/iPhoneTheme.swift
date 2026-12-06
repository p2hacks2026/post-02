import SwiftUI

enum iPhoneTheme {
    static let background = Color(red: 0.96, green: 0.96, blue: 0.97)
    static let cardBackground = Color.white
    static let accentPurple = Color(red: 0.49, green: 0.37, blue: 0.80)
    static let softPurple = Color(red: 0.89, green: 0.85, blue: 0.98)
    static let barLightPurple = Color(red: 0.77, green: 0.69, blue: 0.96)
    static let alertPinkBg = Color(red: 0.97, green: 0.84, blue: 0.89)
    static let accentPink = Color(red: 0.94, green: 0.50, blue: 0.62)
    static let textPrimary = Color(red: 0.16, green: 0.15, blue: 0.22)
    static let textSecondary = Color(red: 0.48, green: 0.47, blue: 0.54)
}

struct iPhoneCardModifier: ViewModifier {
    var backgroundColor: Color = iPhoneTheme.cardBackground
    var cornerRadius: CGFloat = 24

    func body(content: Content) -> some View {
        content
            .background(backgroundColor)
            .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
            .shadow(color: Color.black.opacity(0.04), radius: 12, x: 0, y: 4)
    }
}

extension View {
    func iPhoneCard(
        backgroundColor: Color = iPhoneTheme.cardBackground,
        cornerRadius: CGFloat = 24
    ) -> some View {
        modifier(iPhoneCardModifier(backgroundColor: backgroundColor, cornerRadius: cornerRadius))
    }
}
