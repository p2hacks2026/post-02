import SwiftUI
import Charts

struct BlinkDetailView: View {
    @ObservedObject var store: iPhoneStore
    @Environment(\.dismiss) private var dismiss
    @State private var selectedPeriod: ReportPeriod = .day

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                // ヘッダー
                ZStack {
                    HStack {
                        Button {
                            dismiss()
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

                // タイトル & 期間切替ピル
                HStack(alignment: .center) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("瞬き")
                            .font(.title2.bold())
                            .foregroundStyle(iPhoneTheme.textPrimary)
                        Text(periodSubtitle)
                            .font(.caption)
                            .foregroundStyle(iPhoneTheme.textSecondary)
                    }
                    Spacer()
                    periodSelector
                }

                // メイングラフカード
                VStack(alignment: .leading, spacing: 14) {
                    HStack(alignment: .top) {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(averageLabel)
                                .font(.caption)
                                .foregroundStyle(iPhoneTheme.textSecondary)
                            HStack(alignment: .firstTextBaseline, spacing: 4) {
                                Text(averageValueText)
                                    .font(.system(size: 34, weight: .bold))
                                    .foregroundStyle(iPhoneTheme.textPrimary)
                                Text("回/分")
                                    .font(.subheadline.bold())
                                    .foregroundStyle(iPhoneTheme.textPrimary)
                            }
                        }
                        Spacer()
                        VStack(alignment: .trailing, spacing: 4) {
                            Text(diffHeaderText)
                                .font(.subheadline.bold())
                                .foregroundStyle(iPhoneTheme.textPrimary)
                            Text(previousPeriodText)
                                .font(.caption)
                                .foregroundStyle(iPhoneTheme.textSecondary)
                        }
                    }

                    VStack(alignment: .leading, spacing: 2) {
                        Text(chartTitle)
                            .font(.subheadline.bold())
                            .foregroundStyle(iPhoneTheme.textPrimary)
                        if selectedPeriod == .day {
                            Text("10:00–11:00 ・ 15分平均")
                                .font(.caption)
                                .foregroundStyle(iPhoneTheme.textSecondary)
                        }
                    }

                    // グラフ本体
                    chartView
                        .frame(height: 190)

                    Text(footnoteText)
                        .font(.caption2)
                        .foregroundStyle(iPhoneTheme.textSecondary)
                }
                .padding(20)
                .iPhoneCard()

                // 下部サマリーカード
                if selectedPeriod == .day {
                    HStack(spacing: 14) {
                        // TODO: Assetsにキャラクター顔アイコンを追加したら差し替え
                        Text("🐵")
                            .font(.system(size: 36))
                        VStack(alignment: .leading, spacing: 4) {
                            Text("\(store.alertTimeText) \(store.alertTitle)")
                                .font(.subheadline.bold())
                                .foregroundStyle(iPhoneTheme.textPrimary)
                            Text(store.alertDetailText)
                                .font(.caption)
                                .foregroundStyle(iPhoneTheme.textSecondary)
                        }
                        Spacer()
                    }
                    .padding(18)
                    .iPhoneCard(backgroundColor: iPhoneTheme.alertPinkBg, cornerRadius: 20)
                } else {
                    HStack {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("記録あり")
                                .font(.subheadline.bold())
                                .foregroundStyle(iPhoneTheme.textPrimary)
                            Text("記録のない期間は集計しません")
                                .font(.caption2)
                                .foregroundStyle(iPhoneTheme.textSecondary)
                        }
                        Spacer()
                        Text(recordedCountText)
                            .font(.headline.bold())
                            .foregroundStyle(iPhoneTheme.textPrimary)
                    }
                    .padding(18)
                    .iPhoneCard(backgroundColor: iPhoneTheme.softPurple, cornerRadius: 20)
                }

                Text("サンプルデータ・診断値ではありません")
                    .font(.caption2)
                    .foregroundStyle(iPhoneTheme.textSecondary)
                    .padding(.leading, 4)
            }
            .padding(.horizontal, 20)
            .padding(.top, 8)
            .padding(.bottom, 100)
        }
        .background(iPhoneTheme.background)
        .toolbar(.hidden, for: .navigationBar)
    }

    // MARK: - 期間切替セグメント
    private var periodSelector: some View {
        HStack(spacing: 4) {
            ForEach(ReportPeriod.allCases) { period in
                let isSelected = selectedPeriod == period
                Button {
                    withAnimation(.easeInOut(duration: 0.2)) {
                        selectedPeriod = period
                    }
                } label: {
                    Text(period.rawValue)
                        .font(.caption.bold())
                        .foregroundStyle(isSelected ? iPhoneTheme.textPrimary : iPhoneTheme.textPrimary.opacity(0.7))
                        .frame(width: 40, height: 30)
                        .background(isSelected ? Color.white : Color.clear)
                        .clipShape(Capsule())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(4)
        .background(iPhoneTheme.barLightPurple.opacity(0.65))
        .clipShape(Capsule())
    }

    // MARK: - グラフ分岐
    @ViewBuilder
    private var chartView: some View {
        switch selectedPeriod {
        case .day:
            Chart {
                RuleMark(y: .value("通知目安", 10))
                    .foregroundStyle(iPhoneTheme.accentPink.opacity(0.7))
                    .lineStyle(StrokeStyle(lineWidth: 1.5, dash: [4, 4]))
                    .annotation(position: .top, alignment: .trailing) {
                        Text("通知目安")
                            .font(.caption2)
                            .foregroundStyle(iPhoneTheme.textSecondary)
                    }

                ForEach(store.dayBlinkPoints) { item in
                    if let val = item.value {
                        LineMark(
                            x: .value("時刻", item.label),
                            y: .value("回数", val)
                        )
                        .foregroundStyle(iPhoneTheme.accentPurple)
                        .lineStyle(StrokeStyle(lineWidth: 2.5))

                        PointMark(
                            x: .value("時刻", item.label),
                            y: .value("回数", val)
                        )
                        .foregroundStyle(item.isAlert ? iPhoneTheme.accentPink : iPhoneTheme.accentPurple)
                        .symbolSize(item.isAlert ? 90 : 40)
                        .annotation(position: .top) {
                            if item.isAlert {
                                Text("!")
                                    .font(.headline.bold())
                                    .foregroundStyle(iPhoneTheme.accentPink)
                            }
                        }
                    }
                }
            }
            .chartYScale(domain: 0...20)
            .chartYAxis {
                AxisMarks(position: .leading, values: [0, 10, 20])
            }

        case .week, .month, .year:
            let points = currentBarPoints
            let refValue = referenceAverageValue
            Chart {
                ForEach(points) { item in
                    BarMark(
                        x: .value("期間", item.label),
                        y: .value("回数", item.value ?? 0)
                    )
                    .foregroundStyle(
                        item.isHighlighted
                        ? iPhoneTheme.accentPurple
                        : iPhoneTheme.barLightPurple
                    )
                    .cornerRadius(selectedPeriod == .month ? 3 : 6)
                }

                RuleMark(y: .value("前回平均", refValue))
                    .foregroundStyle(Color.gray.opacity(0.7))
                    .lineStyle(StrokeStyle(lineWidth: 1.5, dash: [4, 4]))
            }
            .chartYScale(domain: 0...20)
            .chartYAxis {
                AxisMarks(position: .leading, values: [0, 10, 20])
            }
        }
    }

    // MARK: - 期間ごとの表示テキスト
    private var currentBarPoints: [MetricPoint] {
        switch selectedPeriod {
        case .day: return store.dayBlinkPoints
        case .week: return store.weekBlinkPoints
        case .month: return store.monthBlinkPoints
        case .year: return store.yearBlinkPoints
        }
    }

    private var periodSubtitle: String {
        switch selectedPeriod {
        case .day: return "12月6日"
        case .week: return "11/30–12/6"
        case .month: return "11/7–12/6"
        case .year: return "2026年"
        }
    }

    private var averageLabel: String {
        switch selectedPeriod {
        case .day: return "今日の平均"
        case .week: return "週平均"
        case .month: return "月平均"
        case .year: return "年平均"
        }
    }

    private var averageValueText: String {
        switch selectedPeriod {
        case .day: return "\(store.currentBlinkRate)"
        case .week: return "14.2"
        case .month: return "13.6"
        case .year: return "13.7"
        }
    }

    private var diffHeaderText: String {
        switch selectedPeriod {
        case .day: return "+3 回/分"
        case .week: return "+0.8 回/分"
        case .month: return "+0.6 回/分"
        case .year: return "+0.9 回/分"
        }
    }

    private var previousPeriodText: String {
        switch selectedPeriod {
        case .day: return "前回 14 回/分"
        case .week: return "前週 13.4 回/分"
        case .month: return "前の30日 13.0 回/分"
        case .year: return "前年 12.8 回/分"
        }
    }

    private var chartTitle: String {
        switch selectedPeriod {
        case .day: return "時間ごとの推移"
        case .week, .month: return "日ごとの平均"
        case .year: return "月ごとの平均"
        }
    }

    private var footnoteText: String {
        switch selectedPeriod {
        case .day: return "点線：通知の目安（暫定）"
        case .week: return "点線：前週の平均"
        case .month: return "点線：前の30日の平均"
        case .year: return "点線：前年の平均"
        }
    }

    private var referenceAverageValue: Double {
        switch selectedPeriod {
        case .day: return 10.0
        case .week: return 13.4
        case .month: return 13.0
        case .year: return 12.8
        }
    }

    private var recordedCountText: String {
        switch selectedPeriod {
        case .day: return ""
        case .week: return "5 / 7日"
        case .month: return "24 / 30日"
        case .year: return "11 / 12か月"
        }
    }
}
