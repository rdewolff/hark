import UIKit

/// The voice control template's pictures: the Hark mark (docs/assets/logo.svg, drawn as in
/// targets/widget/CallWidget.swift) on the app's dark background, moving a little in each state.
/// CarPlay plays an animated image in a loop, between 0.3 and 5 seconds a cycle.
enum CarPlayArt {
  /// The template's largest image, in points.
  static let size = CGSize(width: 150, height: 150)

  private static let screen = UIColor(red: 10 / 255, green: 10 / 255, blue: 10 / 255, alpha: 1)
  private static let foreground = UIColor(red: 245 / 255, green: 245 / 255, blue: 245 / 255, alpha: 1)
  private static let primary = UIColor(red: 52 / 255, green: 107 / 255, blue: 241 / 255, alpha: 1)
  private static let ringStart = UIColor(red: 125 / 255, green: 211 / 255, blue: 252 / 255, alpha: 1)

  /// The mark's proportions, from the logo: a 41.8 wide ring, 4.8 thick, around a 10.8 dot.
  private static let ringDiameter: CGFloat = 92
  private static let ringWidth = ringDiameter * 4.8 / 41.8
  private static let dotDiameter = ringDiameter * 10.8 / 41.8

  /// `state` is one of the template's states: connecting, listening, speaking, working.
  static func image(for state: String, scale: CGFloat) -> UIImage {
    switch state {
    case "connecting":
      // A short arc going round, the dot dimmed: not talking yet.
      return animated(frames: 12, duration: 1.2, scale: scale) { context, progress in
        drawArc(context, from: progress * 360, sweep: 100, dot: 0.45)
      }
    case "speaking":
      // The ring, and a wave leaving it.
      return animated(frames: 12, duration: 1.2, scale: scale) { context, progress in
        drawWave(context, progress: progress)
        drawArc(context, from: 0, sweep: 360, dot: 1)
      }
    case "working":
      // Most of the ring going round, slower: T3 Code is busy.
      return animated(frames: 16, duration: 1.6, scale: scale) { context, progress in
        drawArc(context, from: progress * 360, sweep: 270, dot: 1)
      }
    default:
      // Listening: the mark at rest.
      return render(scale: scale) { context in drawArc(context, from: 0, sweep: 360, dot: 1) }
    }
  }

  private static func animated(
    frames: Int,
    duration: TimeInterval,
    scale: CGFloat,
    draw: @escaping (CGContext, CGFloat) -> Void
  ) -> UIImage {
    let images = (0..<frames).map { frame in
      render(scale: scale) { context in draw(context, CGFloat(frame) / CGFloat(frames)) }
    }
    return UIImage.animatedImage(with: images, duration: duration) ?? images[0]
  }

  private static func render(scale: CGFloat, _ draw: (CGContext) -> Void) -> UIImage {
    let format = UIGraphicsImageRendererFormat()
    format.scale = scale
    format.opaque = false
    return UIGraphicsImageRenderer(size: size, format: format).image { renderer in
      let context = renderer.cgContext
      screen.setFill()
      context.fillEllipse(in: CGRect(origin: .zero, size: size))
      draw(context)
    }
  }

  private static var center: CGPoint { CGPoint(x: size.width / 2, y: size.height / 2) }

  /// The ring, whole or as an arc starting at `from` degrees (clockwise from the top), and the dot.
  private static func drawArc(_ context: CGContext, from: CGFloat, sweep: CGFloat, dot: CGFloat) {
    let radius = (ringDiameter - ringWidth) / 2
    let start = (from - 90) * .pi / 180
    let path = UIBezierPath(
      arcCenter: center,
      radius: radius,
      startAngle: start,
      endAngle: start + sweep * .pi / 180,
      clockwise: true
    )
    context.saveGState()
    context.addPath(path.cgPath.copy(
      strokingWithWidth: ringWidth,
      lineCap: sweep < 360 ? .round : .butt,
      lineJoin: .round,
      miterLimit: 1
    ))
    context.clip()
    drawGradient(context, alpha: 1)
    context.restoreGState()

    foreground.withAlphaComponent(dot).setFill()
    context.fillEllipse(in: CGRect(
      x: center.x - dotDiameter / 2,
      y: center.y - dotDiameter / 2,
      width: dotDiameter,
      height: dotDiameter
    ))
  }

  /// A thin ring that grows from the mark and fades out.
  private static func drawWave(_ context: CGContext, progress: CGFloat) {
    let inner = ringDiameter / 2
    let outer = size.width / 2 - 4
    let radius = inner + (outer - inner) * progress
    let width = ringWidth * 0.5
    let path = UIBezierPath(
      arcCenter: center,
      radius: radius - width / 2,
      startAngle: 0,
      endAngle: 2 * .pi,
      clockwise: true
    )
    context.saveGState()
    context.addPath(path.cgPath.copy(
      strokingWithWidth: width,
      lineCap: .butt,
      lineJoin: .round,
      miterLimit: 1
    ))
    context.clip()
    drawGradient(context, alpha: 0.6 * (1 - progress))
    context.restoreGState()
  }

  /// The logo's gradient, light blue at the top left to the app's blue at the bottom right.
  private static func drawGradient(_ context: CGContext, alpha: CGFloat) {
    let colors = [ringStart.withAlphaComponent(alpha).cgColor, primary.withAlphaComponent(alpha).cgColor]
    guard
      let gradient = CGGradient(
        colorsSpace: CGColorSpaceCreateDeviceRGB(),
        colors: colors as CFArray,
        locations: [0, 1]
      )
    else { return }
    context.drawLinearGradient(
      gradient,
      start: .zero,
      end: CGPoint(x: size.width, y: size.height),
      options: []
    )
  }
}
