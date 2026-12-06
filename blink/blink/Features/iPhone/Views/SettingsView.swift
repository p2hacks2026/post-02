import SwiftUI

struct SettingsView: View {
    @ObservedObject var store: iPhoneStore
    @Binding var selectedTab: iPhoneTab

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                // ヘッダー
                ZStack {
                    HStack {
                        Button {
                            selectedTab = .home
                        } label: {
                            Image(systemName: "chevron.left")
                                .font(.title3.weight(.semibold))
                                .foregroundStyle(iPhoneTheme.textSecondary)
                        }
                        Spacer()
                    }
                    Text("設定")
                        .font(.headline.bold())
                        .foregroundStyle(iPhoneTheme.textPrimary)
                }

                // キャラクター選択カード
                HStack(spacing: 16) {
                    // TODO: Assetsにキャラクター顔アイコンを追加したら差し替え
                    Text("🐵")
                        .font(.system(size: 44))
                    VStack(alignment: .leading, spacing: 4) {
                        Text("キャラクター")
                            .font(.headline.bold())
                            .foregroundStyle(iPhoneTheme.textPrimary)
                        Text(store.selectedCharacterName)
                            .font(.subheadline)
                            .foregroundStyle(iPhoneTheme.textSecondary)
                    }
                    Spacer()
                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(iPhoneTheme.textSecondary)
                }
                .padding(20)
                .iPhoneCard(backgroundColor: iPhoneTheme.softPurple, cornerRadius: 24)

                // 通知セクション
                VStack(alignment: .leading, spacing: 8) {
                    Text("通知")
                        .font(.caption)
                        .foregroundStyle(iPhoneTheme.textSecondary)
                        .padding(.leading, 4)

                    VStack(spacing: 0) {
                        HStack {
                            Text("通知のタイミング")
                                .font(.subheadline.bold())
                                .foregroundStyle(iPhoneTheme.textPrimary)
                            Spacer()
                            Text(store.notificationIntervalText)
                                .font(.subheadline)
                                .foregroundStyle(iPhoneTheme.textSecondary)
                            Image(systemName: "chevron.right")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(iPhoneTheme.textSecondary)
                        }
                        .padding(.vertical, 16)

                        Divider()

                        Toggle(isOn: $store.isSubtleNotificationEnabled) {
                            Text("控えめな通知")
                                .font(.subheadline.bold())
                                .foregroundStyle(iPhoneTheme.textPrimary)
                        }
                        .tint(iPhoneTheme.barLightPurple)
                        .padding(.vertical, 12)
                    }
                    .padding(.horizontal, 18)
                    .iPhoneCard()
                }

                // 画面とデバイスセクション
                VStack(alignment: .leading, spacing: 8) {
                    Text("画面とデバイス")
                        .font(.caption)
                        .foregroundStyle(iPhoneTheme.textSecondary)
                        .padding(.leading, 4)

                    VStack(spacing: 0) {
                        Toggle(isOn: $store.isAutoDisplayAdjustEnabled) {
                            Text("自動画面調整")
                                .font(.subheadline.bold())
                                .foregroundStyle(iPhoneTheme.textPrimary)
                        }
                        .tint(iPhoneTheme.barLightPurple)
                        .padding(.vertical, 12)

                        Divider()

                        Toggle(isOn: $store.isAppleWatchEnabled) {
                            Text("Apple Watch")
                                .font(.subheadline.bold())
                                .foregroundStyle(iPhoneTheme.textPrimary)
                        }
                        .tint(iPhoneTheme.barLightPurple)
                        .padding(.vertical, 12)

                        Divider()

                        HStack {
                            Text("Macとの接続")
                                .font(.subheadline.bold())
                                .foregroundStyle(iPhoneTheme.textPrimary)
                            Spacer()
                            Text(store.isPCConnected ? "接続中" : "未接続")
                                .font(.subheadline)
                                .foregroundStyle(iPhoneTheme.textSecondary)
                            Image(systemName: "chevron.right")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(iPhoneTheme.textSecondary)
                        }
                        .padding(.vertical, 16)
                    }
                    .padding(.horizontal, 18)
                    .iPhoneCard()
                }

                Text("カメラ映像は保存しません。")
                    .font(.caption2)
                    .foregroundStyle(iPhoneTheme.textSecondary)
                    .padding(.leading, 4)
            }
            .padding(.horizontal, 20)
            .padding(.top, 8)
            .padding(.bottom, 100)
        }
        .background(iPhoneTheme.background)
    }
}
