//
//  ProximityDetector.swift
//  blink
//
//  Created by Nonno on 2026/12/06.
//

import Foundation

nonisolated struct ProximityDetector {
    enum State { case calibrating, normal, near }

    private let enterRatio = 1.25      // これ以上で接近
    private let exitRatio = 1.12       // これ以下で復帰
    private let enterDuration = 2.0    // 「接近」と判定するまでの秒数
    private let exitDuration = 0.5     // 「普段の位置」に戻すまでの秒数
    private let sampleCount = 30       // 基準作りに使う回数
    private let smoothing = 0.3        // 小さいほどなめらか
    private let maxGap = 1.0

    private(set) var state: State = .calibrating
    private(set) var ratio: Double?
    private var samples: [Double] = []
    private var baseline: Double?
    private var smoothed: Double?
    private var candidateSince: TimeInterval?
    private var lastTime: TimeInterval?

    var calibrationProgress: Double { Double(samples.count) / Double(sampleCount) }

    mutating func update(faceWidth: Double?, at time: TimeInterval) {
        if let lastTime, time - lastTime > maxGap {
            smoothed = nil
            candidateSince = nil
        }
        lastTime = time

        // 顔がないときは状態を保ち、継続時間だけやり直す
        guard let faceWidth, faceWidth > 0 else {
            ratio = nil
            smoothed = nil
            candidateSince = nil
            return
        }

        guard let baseline else {
            samples.append(faceWidth)
            if samples.count >= sampleCount {
                self.baseline = samples.sorted()[samples.count / 2]
                state = .normal
            }
            return
        }

        let value = smoothed.map { $0 + smoothing * (faceWidth - $0) } ?? faceWidth
        smoothed = value
        let current = value / baseline
        ratio = current

        let shouldSwitch: Bool
        switch state {
        case .normal: shouldSwitch = current >= enterRatio
        case .near: shouldSwitch = current <= exitRatio
        case .calibrating: return
        }

        guard shouldSwitch else {
            candidateSince = nil
            return
        }
        let since = candidateSince ?? time
        candidateSince = since
        // 普段の状態なら接近用、接近中なら復帰用の秒数を使う
        let requiredDuration = state == .normal ? enterDuration : exitDuration
        if time - since >= requiredDuration {
            state = state == .normal ? .near : .normal
            candidateSince = nil
        }
    }
}
