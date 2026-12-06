import SwiftUI

struct HomeView: View {
    @ObservedObject var store: iPhoneStore

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                // ヘッダー
                HStack(alignment: .top) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(store.dateText)
                            .font(.subheadline)
                            .foregroundStyle(iPhoneTheme.textSecondary)
                        Text("こんにちは、\(store.userName)さん")
                            .font(.title2.bold())
                            .foregroundStyle(iPhoneTheme.textPrimary)
                    }
                    Spacer()
                    // PC接続中バッジ
                    HStack(spacing: 6) {
                        Circle()
                            .fill(store.isPCConnected ? iPhoneTheme.accentPurple : Color.gray)
                            .frame(width: 7, height: 7)
                        Text(store.isPCConnected ? "PC接続中" : "未接続")
                            .font(.caption.bold())
                            .foregroundStyle(iPhoneTheme.textPrimary)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(Color.white)
                    .clipShape(Capsule())
                    .shadow(color: .black.opacity(0.04), radius: 6, y: 2)
                }

                // キャラクターカード
                VStack(spacing: 24) {
                    // TODO: Assetsにキャラクター画像を追加したら Image("character_meerkat") に差し替え
                    Text("🦦")
                        .font(.system(size: 110))
                        .frame(height: 150)

                    Text(store.currentStatusText)
                        .font(.title2.bold())
                        .foregroundStyle(iPhoneTheme.textPrimary)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 44)
                .iPhoneCard(backgroundColor: iPhoneTheme.softPurple, cornerRadius: 28)

                // 前回比カード
                VStack(alignment: .leading, spacing: 18) {
                    Text("前回比")
                        .font(.subheadline.bold())
                        .foregroundStyle(iPhoneTheme.textPrimary)

                    HStack(spacing: 0) {
                        diffColumn(title: "瞬き", diff: store.blinkDiff, unit: "回/分")
                        diffColumn(title: "距離", diff: store.distanceDiff, unit: "cm")
                        diffColumn(title: "連続作業", diff: store.workDurationDiff, unit: "分")
                    }
                }
                .padding(20)
                .iPhoneCard()
            }
            .padding(.horizontal, 20)
            .padding(.top, 12)
            .padding(.bottom, 100)
        }
    }

    private func diffColumn(title: String, diff: Int, unit: String) -> some View {
        VStack(spacing: 8) {
            Text(title)
                .font(.caption)
                .foregroundStyle(iPhoneTheme.textSecondary)

            Image(systemName: diff >= 0 ? "arrow.up" : "arrow.down")
                .font(.title3.bold())
                .foregroundStyle(iPhoneTheme.accentPurple)

            Text("\(abs(diff)) \(unit)")
                .font(.headline.bold())
                .foregroundStyle(iPhoneTheme.textPrimary)
        }
        .frame(maxWidth: .infinity)
    }
}
