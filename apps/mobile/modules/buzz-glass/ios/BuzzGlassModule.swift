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
  private var menuOpen = false
  private var previousSize = CGSize.zero
  private var menuAnimator: UIViewPropertyAnimator?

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
      material.cornerConfiguration = grouped ? .uniformCorners(radius: .fixed(0)) : .capsule()
      material.clipsToBounds = false
      if reduceTransparency {
        material.effect = nil
        material.clipsToBounds = !grouped
      } else if grouped {
        let container = UIGlassContainerEffect()
        container.spacing = 12
        material.effect = container
      } else {
        let glass = UIGlassEffect(style: .regular)
        glass.isInteractive = true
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
      material.layer.cornerRadius = bounds.height / 2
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
