// Renders caption bars for compose-hero.mjs (this ffmpeg build has no drawtext).
//   swift scripts/compose-hero-captions.swift <spec.json>
// spec: { width, height, font, size, items: [{ out, text, badge }] }
// Writes each item as an RGBA PNG: translucent dark bar, caption text truncated
// with an ellipsis to fit, and an optional "N× speed" badge on the right.
import Foundation
import CoreGraphics
import CoreText
import ImageIO
import UniformTypeIdentifiers

struct Item: Decodable { let out: String; let text: String; let badge: String? }
struct Spec: Decodable { let width: Int; let height: Int; let font: String; let size: Double; let items: [Item] }

let data = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
let spec = try JSONDecoder().decode(Spec.self, from: data)
let font = CTFontCreateWithName(spec.font as CFString, CGFloat(spec.size), nil)
let white = CGColor(red: 0.93, green: 0.95, blue: 0.97, alpha: 1)

func line(_ s: String, _ color: CGColor) -> CTLine {
  let attrs: [NSAttributedString.Key: Any] = [
    NSAttributedString.Key(kCTFontAttributeName as String): font,
    NSAttributedString.Key(kCTForegroundColorAttributeName as String): color,
  ]
  return CTLineCreateWithAttributedString(NSAttributedString(string: s, attributes: attrs))
}
func width(_ l: CTLine) -> Double { CTLineGetTypographicBounds(l, nil, nil, nil) }

for item in spec.items {
  let space = CGColorSpace(name: CGColorSpace.sRGB)!
  let ctx = CGContext(data: nil, width: spec.width, height: spec.height, bitsPerComponent: 8, bytesPerRow: 0,
                      space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
  ctx.setFillColor(CGColor(red: 0.03, green: 0.04, blue: 0.055, alpha: 0.94))
  ctx.fill(CGRect(x: 0, y: 0, width: spec.width, height: spec.height))
  let baseline = Double(spec.height) / 2 - spec.size * 0.3
  var right = Double(spec.width) - 16
  if let badge = item.badge, !badge.isEmpty {
    let b = line(badge, CGColor(red: 0.03, green: 0.04, blue: 0.055, alpha: 1))
    let bw = width(b) + 24
    let bh = spec.size * 1.7
    let rect = CGRect(x: right - bw, y: (Double(spec.height) - bh) / 2, width: bw, height: bh)
    ctx.setFillColor(CGColor(red: 0.95, green: 0.78, blue: 0.3, alpha: 1))
    ctx.addPath(CGPath(roundedRect: rect, cornerWidth: bh / 2, cornerHeight: bh / 2, transform: nil))
    ctx.fillPath()
    ctx.textPosition = CGPoint(x: rect.minX + 12, y: baseline)
    CTLineDraw(b, ctx)
    right = rect.minX - 16
  }
  let avail = right - 16
  var text = item.text
  var l = line(text, white)
  while width(l) > avail && !text.isEmpty {
    text.removeLast()
    l = line(text + "…", white)
  }
  ctx.textPosition = CGPoint(x: 16, y: baseline)
  CTLineDraw(l, ctx)
  let image = ctx.makeImage()!
  let url = URL(fileURLWithPath: item.out) as CFURL
  let dest = CGImageDestinationCreateWithURL(url, UTType.png.identifier as CFString, 1, nil)!
  CGImageDestinationAddImage(dest, image, nil)
  CGImageDestinationFinalize(dest)
}
