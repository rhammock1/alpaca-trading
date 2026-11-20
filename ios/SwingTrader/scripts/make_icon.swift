#!/usr/bin/env swift
// make_icon.swift — generates the Swing Trader app icon (1024×1024, opaque PNG).
// Run from ios/SwingTrader:   swift scripts/make_icon.swift
// (or pass the project directory: swift scripts/make_icon.swift /path/to/ios/SwingTrader)
// Output: SwingTrader/Resources/Assets.xcassets/AppIcon.appiconset/AppIcon.png
//
// The design: the page background #0d0d0d with a rising line chart in the trader series blue #3987e5,
// ending in a dot. Few, thick strokes so it stays legible at 29 pt. Modelled on hazelnut's make_icons.swift.

import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

func cgColor(hex: UInt32, alpha: CGFloat = 1.0) -> CGColor {
    let r = CGFloat((hex >> 16) & 0xFF) / 255.0
    let g = CGFloat((hex >> 8) & 0xFF) / 255.0
    let b = CGFloat(hex & 0xFF) / 255.0
    return CGColor(srgbRed: r, green: g, blue: b, alpha: alpha)
}

let background: UInt32 = 0x0d0d0d
let series: UInt32 = 0x3987e5
let grid: UInt32 = 0x2a2a28

/// Chart points in unit space (x right, y up), a swing that ends higher than it starts.
let points: [(CGFloat, CGFloat)] = [
    (0.00, 0.22), (0.20, 0.42), (0.36, 0.32), (0.56, 0.58), (0.72, 0.50), (1.00, 0.84),
]

func renderIcon(size: Int) -> CGImage? {
    let s = CGFloat(size)
    guard let space = CGColorSpace(name: CGColorSpace.sRGB),
          // noneSkipLast: no alpha channel; App Store icons must be opaque.
          let ctx = CGContext(
            data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0, space: space,
            bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
    else { return nil }

    ctx.setFillColor(cgColor(hex: background))
    ctx.fill(CGRect(x: 0, y: 0, width: s, height: s))

    // Plot area (CoreGraphics origin is bottom-left, so y up matches the unit points).
    let plot = CGRect(x: s * 0.17, y: s * 0.22, width: s * 0.64, height: s * 0.56)

    // Two faint baseline grid lines.
    ctx.setStrokeColor(cgColor(hex: grid))
    ctx.setLineWidth(s * 0.012)
    ctx.setLineCap(.round)
    for fraction: CGFloat in [0.0, 0.5] {
        let y = plot.minY + plot.height * fraction
        ctx.move(to: CGPoint(x: plot.minX, y: y))
        ctx.addLine(to: CGPoint(x: plot.maxX, y: y))
    }
    ctx.strokePath()

    let mapped = points.map { CGPoint(x: plot.minX + $0.0 * plot.width, y: plot.minY + $0.1 * plot.height) }

    // Soft fill under the line, fading down.
    let area = CGMutablePath()
    area.move(to: CGPoint(x: mapped[0].x, y: plot.minY))
    for p in mapped { area.addLine(to: p) }
    area.addLine(to: CGPoint(x: mapped[mapped.count - 1].x, y: plot.minY))
    area.closeSubpath()
    if let gradient = CGGradient(
        colorsSpace: space, colors: [cgColor(hex: series, alpha: 0.38), cgColor(hex: series, alpha: 0.0)] as CFArray,
        locations: [0, 1]) {
        ctx.saveGState()
        ctx.addPath(area)
        ctx.clip()
        ctx.drawLinearGradient(
            gradient, start: CGPoint(x: 0, y: plot.maxY), end: CGPoint(x: 0, y: plot.minY), options: [])
        ctx.restoreGState()
    }

    // The line.
    let line = CGMutablePath()
    line.addLines(between: mapped)
    ctx.addPath(line)
    ctx.setStrokeColor(cgColor(hex: series))
    ctx.setLineWidth(s * 0.055)
    ctx.setLineCap(.round)
    ctx.setLineJoin(.round)
    ctx.strokePath()

    // End dot.
    let end = mapped[mapped.count - 1]
    let dot = s * 0.06
    ctx.setFillColor(cgColor(hex: series))
    ctx.fillEllipse(in: CGRect(x: end.x - dot, y: end.y - dot, width: dot * 2, height: dot * 2))

    return ctx.makeImage()
}

func writePNG(_ image: CGImage, to path: String) -> Bool {
    let url = URL(fileURLWithPath: path) as CFURL
    guard let dest = CGImageDestinationCreateWithURL(url, UTType.png.identifier as CFString, 1, nil) else {
        return false
    }
    CGImageDestinationAddImage(dest, image, nil)
    return CGImageDestinationFinalize(dest)
}

let projectRoot = CommandLine.arguments.count > 1
    ? CommandLine.arguments[1] : FileManager.default.currentDirectoryPath
let dir = "\(projectRoot)/SwingTrader/Resources/Assets.xcassets/AppIcon.appiconset"
try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)

guard let image = renderIcon(size: 1024) else {
    print("Failed to render the icon")
    exit(1)
}
let path = "\(dir)/AppIcon.png"
guard writePNG(image, to: path) else {
    print("Failed to write \(path)")
    exit(1)
}
print("AppIcon.png -> \(path)")
