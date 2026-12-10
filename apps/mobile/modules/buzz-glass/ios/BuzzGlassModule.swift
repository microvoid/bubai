import ExpoModulesCore
import UIKit

public final class BuzzGlassModule: Module {
  public func definition() -> ModuleDefinition {
    Name("BuzzGlass")
    View(BuzzGlassSurface.self) {
      Prop("grouped") { (view, grouped: Bool) in view.grouped = grouped }
      Prop("menuOpen") { (view, open: Bool) in view.setMenuOpen(open) }
      Prop("appearance") { (view, mode: String) in
        view.overrideUserInterfaceStyle = mode == "dark" ? .dark : .light
      }
      Prop("fallbackColor") { (view, color: UIColor?) in view.fallbackColor = color }
      Prop("cornerRadius") { (view, radius: Double?) in view.cornerRadius = radius }
      Prop("spacing", 12.0) { (view, spacing: Double) in view.spacing = spacing }
      Prop("interactive", true) { (view, interactive: Bool) in view.interactive = interactive }
      Prop("tintColor") { (view, color: UIColor?) in view.glassTintColor = color }
    }
  }
}

final class BuzzGlassSurface: ExpoView {
  private let material = UIVisualEffectView()
  var grouped = false {
    didSet { if grouped != oldValue { updateMaterial() } }
  }
  var fallbackColor: UIColor? {
    didSet { updateBackground() }
  }
  var cornerRadius: Double? {
    didSet { if cornerRadius != oldValue { updateMaterial() } }
  }
  var spacing: Double = 12 {
    didSet { if spacing != oldValue { updateMaterial() } }
  }
  var interactive = true {
    didSet { if interactive != oldValue { updateMaterial() } }
  }
  var glassTintColor: UIColor? {
    didSet { if glassTintColor != oldValue { updateMaterial() } }
  }
  private var menuOpen = false
  private var previousSize = CGSize.zero
  private var menuAnimator: UIViewPropertyAnimator?

  private var resolvedCornerRadius: Double? {
    guard let cornerRadius, cornerRadius.isFinite, cornerRadius > 0 else {
      return nil
    }
    return cornerRadius
  }

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    material.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    addSubview(material)
    updateMaterial()
    NotificationCenter.default.addObserver(self, selector: #selector(updateMaterial),
      name: UIAccessibility.reduceTransparencyStatusDidChangeNotification, object: nil)
  }

  @objc private func updateMaterial() {
    setNeedsLayout()
    updateBackground()
    let reduceTransparency = UIAccessibility.isReduceTransparencyEnabled
    #if compiler(>=6.2)
    if #available(iOS 26, *) {
      if grouped {
        material.cornerConfiguration = .uniformCorners(radius: .fixed(0))
      } else if let radius = resolvedCornerRadius {
        material.cornerConfiguration = .uniformCorners(radius: .fixed(radius))
      } else {
        material.cornerConfiguration = .capsule()
      }
      material.clipsToBounds = false
      if reduceTransparency {
        material.effect = nil
        material.clipsToBounds = !grouped
      } else if grouped {
        let container = UIGlassContainerEffect()
        container.spacing = CGFloat(spacing)
        material.effect = container
      } else {
        let glass = UIGlassEffect(style: .regular)
        glass.isInteractive = interactive
        if let glassTintColor {
          glass.tintColor = glassTintColor
        }
        material.effect = glass
      }
      return
    }
    #endif
    material.clipsToBounds = !grouped
    material.effect = grouped || reduceTransparency ? nil : UIBlurEffect(style: .systemMaterial)
  }

  private func updateBackground() {
    material.backgroundColor = !grouped && UIAccessibility.isReduceTransparencyEnabled
      ? (fallbackColor ?? .secondarySystemBackground) : .clear
  }

  // Keep the actual pressable and its artwork in the material's touch and
  // compositing hierarchy. A sibling pressable never touches interactive glass.
  override func mountChildComponentView(_ child: UIView, index: Int) {
    material.contentView.insertSubview(child, at: index)
  }

  override func unmountChildComponentView(_ child: UIView, index: Int) {
    child.removeFromSuperview()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    material.frame = bounds
    if material.clipsToBounds {
      material.layer.cornerCurve = .continuous
      if let radius = resolvedCornerRadius {
        material.layer.cornerRadius = min(CGFloat(radius), bounds.height / 2)
      } else {
        material.layer.cornerRadius = bounds.height / 2
      }
    }
    if grouped && bounds.size != previousSize {
      previousSize = bounds.size
      applyMenuState(animated: false)
    }
  }

  func setMenuOpen(_ open: Bool) {
    guard menuOpen != open else { return }
    menuOpen = open
    applyMenuState(animated: !UIAccessibility.isReduceMotionEnabled)
  }

  private func applyMenuState(animated: Bool) {
    let shortcuts = material.contentView.subviews.compactMap { $0 as? BuzzGlassSurface }
    guard shortcuts.count == 3 else { return }
    let sides = [shortcuts[0], shortcuts[2]]
    let open = menuOpen
    let middle = bounds.midX
    let move = {
      for side in sides {
        side.transform = open
          ? CGAffineTransform(translationX: middle - side.center.x, y: 0).scaledBy(x: 0.9, y: 0.9)
          : .identity
      }
    }
    let fade = { for side in sides { side.alpha = open ? 0 : 1 } }
    if let animator = menuAnimator, animator.state == .active {
      animator.stopAnimation(false)
      animator.finishAnimation(at: .current)
    }
    menuAnimator = nil
    guard animated else {
      UIView.performWithoutAnimation { move(); fade() }
      return
    }
    let timing = UICubicTimingParameters(controlPoint1: CGPoint(x: 0.215, y: 0.61),
                                        controlPoint2: CGPoint(x: 0.355, y: 1))
    let animator = UIViewPropertyAnimator(duration: 0.18, timingParameters: timing)
    animator.addAnimations(move)
    animator.addAnimations(fade, delayFactor: open ? 0.5 : 0)
    menuAnimator = animator
    animator.startAnimation()
  }
}
