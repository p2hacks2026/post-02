import Foundation
import Combine

enum iPhoneTab: Hashable {
    case home, report, settings
}

enum ReportPeriod: String, CaseIterable, Identifiable {
    case day = "日"
    case week = "週"
    case month = "月"
    case year = "年"
    var id: String { rawValue }
}

struct MetricPoint: Identifiable {
    let id = UUID()
    let label: String
    let value: Double?      // nil は記録なし（欠損）を表現
    let isHighlighted: Bool
    let isAlert: Bool

    init(label: String, value: Double?, isHighlighted: Bool = false, isAlert: Bool = false) {
        self.label = label
        self.value = value
        self.isHighlighted = isHighlighted
        self.isAlert = isAlert
    }
}

final class iPhoneStore: ObservableObject {
    // MARK: - ホーム画面用データ
    @Published var userName: String = "さくら"
    @Published var dateText: String = "12月6日 (日)"
    @Published var isPCConnected: Bool = true
    @Published var currentStatusText: String = "休憩中"

    // 前回比
    @Published var blinkDiff: Int = 3           // +3 回/分
    @Published var distanceDiff: Int = 3        // +3 cm
    @Published var workDurationDiff: Int = -7   // -7 分

    // MARK: - レポート一覧用データ
    @Published var reportDateText: String = "12月6日"
    @Published var alertTimeText: String = "10:30"
    @Published var alertTitle: String = "瞬きが減少"
    @Published var alertDetailText: String = "8 → 15回/分"

    @Published var currentBlinkRate: Int = 17
    @Published var recentBlinkBars: [Double] = [12, 15, 13, 14, 17]

    @Published var currentDistanceCm: Int = 51
    @Published var recentDistancePoints: [Double] = [48, 46, 54, 48, 51]

    @Published var currentWorkMinutes: Int = 38
    @Published var recentWorkBars: [Double] = [48, 42, 46, 44, 38]

    // MARK: - 瞬き詳細（日・週・月・年）用データ
    @Published var dayBlinkPoints: [MetricPoint] = [
        MetricPoint(label: "10:00", value: 18),
        MetricPoint(label: "10:15", value: 14),
        MetricPoint(label: "10:30", value: 8, isAlert: true),
        MetricPoint(label: "10:45", value: 15),
        MetricPoint(label: "11:00", value: 17)
    ]

    @Published var weekBlinkPoints: [MetricPoint] = [
        MetricPoint(label: "11/30", value: nil),
        MetricPoint(label: "12/1", value: 12),
        MetricPoint(label: "12/2", value: 15),
        MetricPoint(label: "12/3", value: nil),
        MetricPoint(label: "12/4", value: 13),
        MetricPoint(label: "12/5", value: 14),
        MetricPoint(label: "12/6", value: 17, isHighlighted: true)
    ]

    @Published var monthBlinkPoints: [MetricPoint] = {
        let values: [Double?] = [
            12, 14, 13, nil, 15, 12, 13, 14, nil, 12,
            15, 14, 13, nil, 16, 13, 12, 15, nil, 14,
            13, 14, 12, nil, 12, 15, nil, 13, 14, 17
        ]
        return values.enumerated().map { idx, val in
            MetricPoint(label: "\(idx + 1)", value: val, isHighlighted: idx == values.count - 1)
        }
    }()

    @Published var yearBlinkPoints: [MetricPoint] = [
        MetricPoint(label: "1月", value: 12.5),
        MetricPoint(label: "2月", value: 13.0),
        MetricPoint(label: "3月", value: nil),
        MetricPoint(label: "4月", value: 12.8),
        MetricPoint(label: "5月", value: 13.4),
        MetricPoint(label: "6月", value: 14.0),
        MetricPoint(label: "7月", value: 13.9),
        MetricPoint(label: "8月", value: 14.3),
        MetricPoint(label: "9月", value: 13.7),
        MetricPoint(label: "10月", value: 14.5),
        MetricPoint(label: "11月", value: 13.4),
        MetricPoint(label: "12月", value: 14.2, isHighlighted: true)
    ]

    // MARK: - 設定画面用データ
    @Published var selectedCharacterName: String = "ブラウン"
    @Published var notificationIntervalText: String = "20分ごと"
    @Published var isSubtleNotificationEnabled: Bool = true
    @Published var isAutoDisplayAdjustEnabled: Bool = true
    @Published var isAppleWatchEnabled: Bool = false
}
