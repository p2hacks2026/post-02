import SwiftUI

struct ReportView: View {
    @ObservedObject var store: iPhoneStore
    @Binding var selectedTab: iPhoneTab

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                // カスタムナビゲーションヘッダー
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
                    Text("レポート")
                        .font(.headline.bold())
                        .foregroundStyle(iPhoneTheme.textPrimary)
                }
                .padding(.bottom, 4)

                // 日付・期間ラベル
                HStack {
                    Text(store.reportDateText)
                    Spacer()
                    Text("直近5日間")
                }
                .font(.caption)
                .foregroundStyle(iPhoneTheme.textSecondary)

                // 警告バナー
                NavigationLink {
                    BlinkDetailView(store: store)
                } label: {
                    HStack {
                        Text("!")
                            .font(.title3.bold())
                            .foregroundStyle(iPhoneTheme.accentPink)
                            .frame(width: 24)
                        Spacer()
                        Text("\(store.alertTimeText) \(store.alertTitle)")
                            .font(.subheadline.bold())
                            .foregroundStyle(iPhoneTheme.textPrimary)
                        Spacer()
                        Image(systemName: "chevron.right")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(iPhoneTheme.textSecondary)
                    }
                    .padding(.horizontal, 18)
                    .padding(.vertical, 16)
                    .iPhoneCard(backgroundColor: iPhoneTheme.alertPinkBg, cornerRadius: 20)
                }
                .buttonStyle(.plain)

                // 瞬きカード
                NavigationLink {
                    BlinkDetailView(store: store)
                } label: {
                    metricCard(
                        title: "瞬き",
                        value: "\(store.currentBlinkRate)",
                        unit: "回/分",
                        diffText: "前回比 \(signedText(store.blinkDiff)) 回/分"
                    ) {
                        MiniBarChart(values: store.recentBlinkBars)
                    }
                }
                .buttonStyle(.plain)

                // 画面との距離カード
                metricCard(
                    title: "画面との距離",
                    value: "\(store.currentDistanceCm)",
                    unit: "cm",
                    diffText: "前回比 \(signedText(store.distanceDiff)) cm"
                ) {
                    MiniLineChart(values: store.recentDistancePoints)
                }

                // 連続作業カード
                metricCard(
                    title: "連続作業",
                    value: "\(store.currentWorkMinutes)",
                    unit: "分",
                    diffText: "前回比 \(signedText(store.workDurationDiff)) 分"
                ) {
                    MiniBarChart(values: store.recentWorkBars)
                }
            }
            .padding(.horizontal, 20)
            .padding(.top, 8)
            .padding(.bottom, 100)
        }
        .background(iPhoneTheme.background)
        .toolbar(.hidden, for: .navigationBar)
    }

    private func metricCard<ChartContent: View>(
        title: String,
        value: String,
        unit: String,
        diffText: String,
        @ViewBuilder chart: () -> ChartContent
    ) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(title)
                    .font(.subheadline.bold())
                    .foregroundStyle(iPhoneTheme.accentPurple)
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(iPhoneTheme.textSecondary)
            }

            HStack(alignment: .bottom) {
                VStack(alignment: .leading, spacing: 6) {
                    HStack(alignment: .firstTextBaseline, spacing: 4) {
                        Text(value)
                            .font(.system(size: 32, weight: .bold))
                            .foregroundStyle(iPhoneTheme.textPrimary)
                        Text(unit)
                            .font(.headline.bold())
                            .foregroundStyle(iPhoneTheme.textPrimary)
                    }
                    Text(diffText)
                        .font(.caption)
                        .foregroundStyle(iPhoneTheme.textSecondary)
                }
                Spacer()
                chart()
                    .frame(width: 110, height: 50)
            }
        }
        .padding(20)
        .iPhoneCard()
    }

    private func signedText(_ value: Int) -> String {
        value >= 0 ? "+\(value)" : "\(value)"
    }
}

// MARK: - カード内ミニグラフ
private struct MiniBarChart: View {
    let values: [Double]

    var body: some View {
        let maxVal = max(values.max() ?? 1, 1)
        HStack(alignment: .bottom, spacing: 6) {
            ForEach(Array(values.enumerated()), id: \.offset) { index, val in
                RoundedRectangle(cornerRadius: 4)
                    .fill(index == values.count - 1 ? iPhoneTheme.accentPurple : Color.gray.opacity(0.22))
                    .frame(height: max(8, CGFloat(val / maxVal) * 46))
            }
        }
    }
}

private struct MiniLineChart: View {
    let values: [Double]

    var body: some View {
        GeometryReader { geo in
            let minVal = (values.min() ?? 0) - 4
            let maxVal = (values.max() ?? 1) + 4
            let range = max(maxVal - minVal, 1)

            let points: [CGPoint] = values.enumerated().map { idx, val in
                let x = geo.size.width * CGFloat(idx) / CGFloat(max(values.count - 1, 1))
                let y = geo.size.height * (1 - CGFloat((val - minVal) / range))
                return CGPoint(x: x, y: y)
            }

            ZStack {
                Path { path in
                    guard let first = points.first else { return }
                    path.move(to: first)
                    for pt in points.dropFirst() {
                        path.addLine(to: pt)
                    }
                }
                .stroke(Color.gray.opacity(0.4), style: StrokeStyle(lineWidth: 2.5, lineCap: .round, lineJoin: .round))

                if points.count >= 2 {
                    Path { path in
                        path.move(to: points[points.count - 2])
                        path.addLine(to: points[points.count - 1])
                    }
                    .stroke(iPhoneTheme.accentPurple, style: StrokeStyle(lineWidth: 2.5, lineCap: .round))

                    Circle()
                        .fill(iPhoneTheme.accentPurple)
                        .frame(width: 7, height: 7)
                        .position(points[points.count - 1])
                }
            }
        }
    }
}
