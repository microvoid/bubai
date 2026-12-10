import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import {
  applyPanRubberBand,
  applyZoomRubberBand,
  clampZoomTranslation,
  computeContainedSize,
  computeDoubleTapTransform,
  computePinchTransform,
  getZoomPanBounds,
  isPointOutsideContainedImage,
  LIGHTBOX_DOUBLE_TAP_SCALE,
  LIGHTBOX_MAX_SCALE,
  LIGHTBOX_MIN_SCALE,
  LIGHTBOX_ZOOM_EPSILON,
} from './lightboxZoom';

describe('lightboxZoom constants & worklet contract', () => {
  test('exports expected zoom scale constants', () => {
    expect(LIGHTBOX_MIN_SCALE).toBe(1);
    expect(LIGHTBOX_MAX_SCALE).toBe(4);
    expect(LIGHTBOX_DOUBLE_TAP_SCALE).toBe(2.5);
    expect(LIGHTBOX_ZOOM_EPSILON).toBe(1.02);
  });

  test('marks every exported pure function with a top-level "worklet"; directive', () => {
    const source = readFileSync(join(import.meta.dir, 'lightboxZoom.ts'), 'utf8');
    const exportedFunctions = [
      'computeContainedSize',
      'applyZoomRubberBand',
      'getZoomPanBounds',
      'clampZoomTranslation',
      'applyPanRubberBand',
      'computePinchTransform',
      'computeDoubleTapTransform',
      'isPointOutsideContainedImage',
    ];

    for (const fnName of exportedFunctions) {
      const pattern = new RegExp(
        `export function ${fnName}\\([^)]*\\)(?::[^{]+)?\\{\\s*["']worklet["'];`,
        'm',
      );
      expect(source).toMatch(pattern);
    }
  });

  test('forbids non-literal / closure-referencing default parameters in all worklets across lightboxZoom.ts and BuzzImageLightbox.tsx', () => {
    const AUTO_WORKLET_GESTURE_CALLBACKS = new Set([
      'onBegin',
      'onStart',
      'onUpdate',
      'onChange',
      'onEnd',
      'onFinalize',
      'onTouchesDown',
      'onTouchesMove',
      'onTouchesUp',
      'onTouchesCancelled',
    ]);
    const AUTO_WORKLET_HOOKS = new Set([
      'useAnimatedStyle',
      'useDerivedValue',
      'useAnimatedProps',
      'useAnimatedReaction',
      'useFrameCallback',
    ]);
    const AUTO_WORKLET_ANIMATION_DRIVERS = new Set(['withTiming', 'withSpring', 'withDecay']);

    const isSafeLiteralDefault = (expr: ts.Expression): boolean => {
      if (
        ts.isNumericLiteral(expr) ||
        ts.isStringLiteral(expr) ||
        ts.isNoSubstitutionTemplateLiteral(expr) ||
        ts.isBigIntLiteral(expr) ||
        expr.kind === ts.SyntaxKind.TrueKeyword ||
        expr.kind === ts.SyntaxKind.FalseKeyword ||
        expr.kind === ts.SyntaxKind.NullKeyword
      ) {
        return true;
      }
      if (
        ts.isPrefixUnaryExpression(expr) &&
        (expr.operator === ts.SyntaxKind.MinusToken || expr.operator === ts.SyntaxKind.PlusToken) &&
        (ts.isNumericLiteral(expr.operand) || ts.isBigIntLiteral(expr.operand))
      ) {
        return true;
      }
      return false;
    };

    const hasWorkletDirective = (fn: ts.FunctionLikeDeclarationBase): boolean => {
      if (!fn.body || !ts.isBlock(fn.body) || fn.body.statements.length === 0) {
        return false;
      }
      const first = fn.body.statements[0];
      return (
        ts.isExpressionStatement(first) &&
        ts.isStringLiteral(first.expression) &&
        first.expression.text === 'worklet'
      );
    };

    const isAutoWorkletCallback = (fn: ts.FunctionLikeDeclarationBase): boolean => {
      const parent = fn.parent;
      if (!parent || !ts.isCallExpression(parent)) {
        return false;
      }
      const callee = parent.expression;
      if (ts.isIdentifier(callee)) {
        return (
          AUTO_WORKLET_HOOKS.has(callee.text) || AUTO_WORKLET_ANIMATION_DRIVERS.has(callee.text)
        );
      }
      if (ts.isPropertyAccessExpression(callee)) {
        return AUTO_WORKLET_GESTURE_CALLBACKS.has(callee.name.text);
      }
      return false;
    };

    const scanWorkletDefaultParams = (
      source: string,
      fileName: string,
    ): { scannedWorklets: number; violations: string[] } => {
      const sourceFile = ts.createSourceFile(
        fileName,
        source,
        ts.ScriptTarget.Latest,
        true,
        fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      );
      let scannedWorklets = 0;
      const violations: string[] = [];

      const checkBindingPattern = (
        pattern: ts.BindingName,
        fnLabel: string,
      ): void => {
        if (ts.isIdentifier(pattern)) return;
        for (const element of pattern.elements) {
          if (ts.isOmittedExpression(element)) continue;
          if (element.initializer && !isSafeLiteralDefault(element.initializer)) {
            const { line } = sourceFile.getLineAndCharacterOfPosition(
              element.initializer.getStart(sourceFile),
            );
            violations.push(
              `${fileName}:${line + 1} (${fnLabel}): non-literal destructured parameter default "${element.getText(sourceFile)}"`,
            );
          }
          checkBindingPattern(element.name, fnLabel);
        }
      };

      const visit = (node: ts.Node): void => {
        if (
          ts.isFunctionDeclaration(node) ||
          ts.isFunctionExpression(node) ||
          ts.isArrowFunction(node) ||
          ts.isMethodDeclaration(node)
        ) {
          if (hasWorkletDirective(node) || isAutoWorkletCallback(node)) {
            scannedWorklets += 1;
            const fnLabel =
              node.name && ts.isIdentifier(node.name) ? node.name.text : 'anonymous worklet';
            for (const param of node.parameters) {
              if (param.initializer && !isSafeLiteralDefault(param.initializer)) {
                const { line } = sourceFile.getLineAndCharacterOfPosition(
                  param.initializer.getStart(sourceFile),
                );
                violations.push(
                  `${fileName}:${line + 1} (${fnLabel}): non-literal default parameter "${param.getText(sourceFile)}"`,
                );
              }
              checkBindingPattern(param.name, fnLabel);
            }
          }
        }
        ts.forEachChild(node, visit);
      };

      visit(sourceFile);
      return { scannedWorklets, violations };
    };

    const lightboxZoomSource = readFileSync(join(import.meta.dir, 'lightboxZoom.ts'), 'utf8');
    const lightboxZoomScan = scanWorkletDefaultParams(lightboxZoomSource, 'lightboxZoom.ts');
    expect(lightboxZoomScan.scannedWorklets).toBeGreaterThanOrEqual(8);
    expect(lightboxZoomScan.violations).toEqual([]);

    const lightboxComponentSource = readFileSync(
      join(import.meta.dir, '../components/BuzzImageLightbox.tsx'),
      'utf8',
    );
    const lightboxComponentScan = scanWorkletDefaultParams(
      lightboxComponentSource,
      'BuzzImageLightbox.tsx',
    );
    expect(lightboxComponentScan.scannedWorklets).toBeGreaterThanOrEqual(20);
    expect(lightboxComponentScan.violations).toEqual([]);

    // Sanity-check that the static guard catches both direct and destructured closure defaults,
    // as well as auto-workletized gesture/Reanimated callbacks, while permitting primitive literals.
    const syntheticRegression = `
      export function brokenWorklet(a: number, b: number = LIGHTBOX_MIN_SCALE) {
        "worklet";
        return a + b;
      }
      export function brokenDestructuredWorklet({ min = LIGHTBOX_MIN_SCALE }: { min?: number }) {
        "worklet";
        return min;
      }
      const g = Gesture.Pinch().onUpdate((e, limit = LIGHTBOX_MAX_SCALE) => e.scale + limit);
      const s = useAnimatedStyle((fallback = MY_CONST) => ({ opacity: fallback }));
      export function safeLiteralWorklet(a = 1, b = -2, c = true, d = "ok", e = null) {
        "worklet";
        return a;
      }
    `;
    const syntheticScan = scanWorkletDefaultParams(syntheticRegression, 'synthetic.tsx');
    expect(syntheticScan.scannedWorklets).toBe(5);
    expect(syntheticScan.violations).toHaveLength(4);
    expect(syntheticScan.violations[0]).toContain('LIGHTBOX_MIN_SCALE');
    expect(syntheticScan.violations[1]).toContain('LIGHTBOX_MIN_SCALE');
    expect(syntheticScan.violations[2]).toContain('LIGHTBOX_MAX_SCALE');
    expect(syntheticScan.violations[3]).toContain('MY_CONST');
  });
});

describe('computeContainedSize', () => {
  test('fits a landscape 16:9 image inside a portrait viewport by width', () => {
    const size = computeContainedSize(390, 844, 1920, 1080);
    expect(size.width).toBe(390);
    expect(size.height).toBeCloseTo(219.375, 6);
  });

  test('fits a narrow tall portrait image inside a portrait viewport by height', () => {
    const size = computeContainedSize(390, 844, 600, 2000);
    expect(size.height).toBe(844);
    expect(size.width).toBeCloseTo(253.2, 6);
  });

  test('fits a square image inside both portrait and landscape viewports', () => {
    expect(computeContainedSize(390, 844, 1024, 1024)).toEqual({ width: 390, height: 390 });
    expect(computeContainedSize(844, 390, 1024, 1024)).toEqual({ width: 390, height: 390 });
  });

  test('scales small images up proportionally to fill the constraining container axis', () => {
    expect(computeContainedSize(400, 600, 200, 100)).toEqual({ width: 400, height: 200 });
    expect(computeContainedSize(400, 600, 100, 300)).toEqual({ width: 200, height: 600 });
  });

  test('never overshoots container bounds due to floating-point division', () => {
    const size = computeContainedSize(390, 844, 700, 300);
    expect(size.width).toBe(390);
    expect(size.width).toBeLessThanOrEqual(390);
    expect(size.height).toBeLessThanOrEqual(844);
    expect(getZoomPanBounds(390, 844, size.width, size.height, 1)).toEqual({ maxX: 0, maxY: 0 });
  });

  test('falls back to safe container dimensions when natural dimensions are unknown or invalid', () => {
    expect(computeContainedSize(390, 844, 0, 0)).toEqual({ width: 390, height: 844 });
    expect(computeContainedSize(390, 844, -100, 500)).toEqual({ width: 390, height: 844 });
    expect(computeContainedSize(390, 844, 500, -100)).toEqual({ width: 390, height: 844 });
    expect(computeContainedSize(390, 844, Number.NaN, 500)).toEqual({ width: 390, height: 844 });
    expect(computeContainedSize(390, 844, 500, Number.POSITIVE_INFINITY)).toEqual({
      width: 390,
      height: 844,
    });
    expect(computeContainedSize(-20, 844, 0, 0)).toEqual({ width: 0, height: 844 });
  });

  test('handles zero or non-finite container dimensions safely', () => {
    expect(computeContainedSize(0, 844, 1920, 1080)).toEqual({ width: 0, height: 0 });
    expect(computeContainedSize(390, 0, 1920, 1080)).toEqual({ width: 0, height: 0 });
    expect(computeContainedSize(Number.NaN, 844, 1920, 1080)).toEqual({ width: 0, height: 0 });
  });
});

describe('applyZoomRubberBand', () => {
  test('returns rawScale unchanged within [minScale, maxScale]', () => {
    expect(applyZoomRubberBand(1)).toBe(1);
    expect(applyZoomRubberBand(1.75)).toBe(1.75);
    expect(applyZoomRubberBand(2.5)).toBe(2.5);
    expect(applyZoomRubberBand(4)).toBe(4);
  });

  test('smoothly damps below minScale and clamps floor to >= 0.7', () => {
    const slightlyUnder = applyZoomRubberBand(0.8);
    const moderatelyUnder = applyZoomRubberBand(0.5);
    const deeplyUnder = applyZoomRubberBand(0.1);
    const zeroScale = applyZoomRubberBand(0);
    const negativeScale = applyZoomRubberBand(-5);

    expect(slightlyUnder).toBeGreaterThan(0.8);
    expect(slightlyUnder).toBeLessThan(1);
    expect(moderatelyUnder).toBeGreaterThan(0.5);
    expect(moderatelyUnder).toBeLessThan(slightlyUnder);
    expect(moderatelyUnder).toBeGreaterThanOrEqual(0.7);

    expect(deeplyUnder).toBeGreaterThanOrEqual(0.7);
    expect(zeroScale).toBe(0.7);
    expect(negativeScale).toBe(0.7);
    expect(applyZoomRubberBand(Number.NEGATIVE_INFINITY)).toBe(0.7);
  });

  test('smoothly damps above maxScale and clamps ceiling to <= maxScale + 0.8', () => {
    const slightlyOver = applyZoomRubberBand(5);
    const moreOver = applyZoomRubberBand(6);
    const extremeOver = applyZoomRubberBand(20);

    expect(slightlyOver).toBeCloseTo(4.25, 6);
    expect(moreOver).toBeCloseTo(4.5, 6);
    expect(slightlyOver).toBeGreaterThan(4);
    expect(slightlyOver).toBeLessThan(5);
    expect(moreOver).toBeGreaterThan(slightlyOver);
    expect(extremeOver).toBeCloseTo(4.8, 6);
    expect(applyZoomRubberBand(Number.POSITIVE_INFINITY)).toBeCloseTo(4.8, 6);
  });

  test('supports custom minScale/maxScale, explicit undefined fallbacks, and handles NaN safely', () => {
    expect(applyZoomRubberBand(2, 1, 3)).toBe(2);
    expect(applyZoomRubberBand(4, 1, 3)).toBeCloseTo(3.25, 6);
    expect(applyZoomRubberBand(10, 1, 3)).toBeCloseTo(3.8, 6);
    expect(applyZoomRubberBand(0.5, undefined, 3)).toBeCloseTo(0.825, 6);
    expect(applyZoomRubberBand(5, 1, undefined)).toBeCloseTo(4.25, 6);
    expect(applyZoomRubberBand(Number.NaN)).toBe(LIGHTBOX_MIN_SCALE);
  });
});

describe('getZoomPanBounds', () => {
  test('returns zero bounds at 1x and under-zoom scales', () => {
    expect(getZoomPanBounds(390, 844, 390, 219.375, 1)).toEqual({ maxX: 0, maxY: 0 });
    expect(getZoomPanBounds(390, 844, 253.2, 844, 1)).toEqual({ maxX: 0, maxY: 0 });
    expect(getZoomPanBounds(390, 844, 390, 844, 0.8)).toEqual({ maxX: 0, maxY: 0 });
  });

  test('computes independent horizontal and vertical pan radii when zoomed', () => {
    // 16:9 landscape image (390x219.375) in 390x844 viewport
    // At 2x: width=780 (>390 -> maxX=195), height=438.75 (<=844 -> maxY=0)
    const at2x = getZoomPanBounds(390, 844, 390, 219.375, 2);
    expect(at2x.maxX).toBeCloseTo(195, 6);
    expect(at2x.maxY).toBe(0);

    // At 4x: width=1560 (maxX=585), height=877.5 (>844 -> maxY=16.75)
    const at4x = getZoomPanBounds(390, 844, 390, 219.375, 4);
    expect(at4x.maxX).toBeCloseTo(585, 6);
    expect(at4x.maxY).toBeCloseTo(16.75, 6);

    // Full-screen image at 2.5x
    const fullAt25 = getZoomPanBounds(400, 800, 400, 800, 2.5);
    expect(fullAt25).toEqual({ maxX: 300, maxY: 600 });
  });

  test('guards against non-finite or negative arguments', () => {
    expect(getZoomPanBounds(390, 844, 390, 844, -2)).toEqual({ maxX: 0, maxY: 0 });
    expect(getZoomPanBounds(390, 844, Number.NaN, 844, 2)).toEqual({ maxX: 0, maxY: 422 });
  });
});

describe('clampZoomTranslation', () => {
  test('preserves coordinates within bounds and clamps overshoot on both axes', () => {
    expect(clampZoomTranslation(40, -80, 120, 200)).toEqual({ x: 40, y: -80 });
    expect(clampZoomTranslation(250, -300, 120, 200)).toEqual({ x: 120, y: -200 });
    expect(clampZoomTranslation(-250, 300, 120, 200)).toEqual({ x: -120, y: 200 });
  });

  test('clamps to +0 (never -0) when bounds are zero or negative', () => {
    const zeroResult = clampZoomTranslation(-50, -25, 0, 0);
    expect(Object.is(zeroResult.x, 0)).toBe(true);
    expect(Object.is(zeroResult.y, 0)).toBe(true);

    const negativeBoundResult = clampZoomTranslation(10, -10, -5, -5);
    expect(Object.is(negativeBoundResult.x, 0)).toBe(true);
    expect(Object.is(negativeBoundResult.y, 0)).toBe(true);
  });

  test('handles NaN and Infinity translations safely', () => {
    expect(clampZoomTranslation(Number.NaN, Number.POSITIVE_INFINITY, 100, 50)).toEqual({
      x: 0,
      y: 50,
    });
    expect(clampZoomTranslation(Number.NEGATIVE_INFINITY, Number.NaN, 100, 50)).toEqual({
      x: -100,
      y: 0,
    });
  });
});

describe('applyPanRubberBand', () => {
  test('returns value unchanged inside [-maxBound, maxBound]', () => {
    expect(applyPanRubberBand(0, 100)).toBe(0);
    expect(applyPanRubberBand(65, 100)).toBe(65);
    expect(applyPanRubberBand(-65, 100)).toBe(-65);
    expect(applyPanRubberBand(100, 100)).toBe(100);
    expect(applyPanRubberBand(-100, 100)).toBe(-100);
  });

  test('attenuates over-drag symmetrically by 0.28 beyond maxBound', () => {
    expect(applyPanRubberBand(200, 100)).toBeCloseTo(128, 6);
    expect(applyPanRubberBand(-200, 100)).toBeCloseTo(-128, 6);
    expect(applyPanRubberBand(150, 100)).toBeCloseTo(114, 6);
    expect(applyPanRubberBand(-150, 100)).toBeCloseTo(-114, 6);
  });

  test('attenuates around zero when maxBound is 0 and normalizes -0 / NaN', () => {
    expect(applyPanRubberBand(100, 0)).toBeCloseTo(28, 6);
    expect(applyPanRubberBand(-100, 0)).toBeCloseTo(-28, 6);
    expect(Object.is(applyPanRubberBand(-0, 50), 0)).toBe(true);
    expect(applyPanRubberBand(Number.NaN, 50)).toBe(0);
  });
});

describe('computePinchTransform', () => {
  test('produces zero jump at pinch start when gestureScale is 1 and focal has not moved', () => {
    const result = computePinchTransform({
      savedScale: 2.2,
      savedTx: -64,
      savedTy: 38,
      startFocalOffsetX: 90,
      startFocalOffsetY: -45,
      currentFocalOffsetX: 90,
      currentFocalOffsetY: -45,
      gestureScale: 1,
    });

    expect(result.scale).toBeCloseTo(2.2, 6);
    expect(result.tx).toBeCloseTo(-64, 6);
    expect(result.ty).toBeCloseTo(38, 6);
  });

  test('keeps the exact content pixel under the stationary off-center focal point when zooming from 1x', () => {
    const focalX = 110;
    const focalY = -75;
    const result = computePinchTransform({
      savedScale: 1,
      savedTx: 0,
      savedTy: 0,
      startFocalOffsetX: focalX,
      startFocalOffsetY: focalY,
      currentFocalOffsetX: focalX,
      currentFocalOffsetY: focalY,
      gestureScale: 2.5,
    });

    expect(result.scale).toBeCloseTo(2.5, 6);
    expect(result.tx).toBeCloseTo(-165, 6);
    expect(result.ty).toBeCloseTo(112.5, 6);

    // RN transform order: [{ translateX }, { translateY }, { scale }] => screenPos = scale * contentPos + t
    expect(result.scale * focalX + result.tx).toBeCloseTo(focalX, 6);
    expect(result.scale * focalY + result.ty).toBeCloseTo(focalY, 6);
  });

  test('supports simultaneous two-finger zoom and pan from an already zoomed state with zero drift', () => {
    const savedScale = 2;
    const savedTx = -100;
    const savedTy = 50;
    const startFocalX = 40;
    const startFocalY = 20;
    const currentFocalX = 65;
    const currentFocalY = -10;

    // Content-space pixel under the initial pinch midpoint
    const contentX = (startFocalX - savedTx) / savedScale;
    const contentY = (startFocalY - savedTy) / savedScale;

    const result = computePinchTransform({
      savedScale,
      savedTx,
      savedTy,
      startFocalOffsetX: startFocalX,
      startFocalOffsetY: startFocalY,
      currentFocalOffsetX: currentFocalX,
      currentFocalOffsetY: currentFocalY,
      gestureScale: 1.5,
    });

    expect(result.scale).toBeCloseTo(3, 6);
    // Verify the same content pixel now renders exactly at the new two-finger midpoint
    expect(result.scale * contentX + result.tx).toBeCloseTo(currentFocalX, 6);
    expect(result.scale * contentY + result.ty).toBeCloseTo(currentFocalY, 6);
  });

  test('tracks pure two-finger pan 1:1 when gestureScale is 1', () => {
    const result = computePinchTransform({
      savedScale: 2,
      savedTx: -30,
      savedTy: 20,
      startFocalOffsetX: 10,
      startFocalOffsetY: -15,
      currentFocalOffsetX: 45,
      currentFocalOffsetY: 25,
      gestureScale: 1,
    });

    expect(result.scale).toBe(2);
    expect(result.tx).toBeCloseTo(5, 6); // -30 + (45 - 10)
    expect(result.ty).toBeCloseTo(60, 6); // 20 + (25 - -15)
  });

  test('preserves focal-point pixel lock even during over-zoom and under-zoom rubber-banding', () => {
    // Over-zoom past maxScale (4)
    const overSavedScale = 3;
    const overSavedTx = -50;
    const overSavedTy = 30;
    const overStartX = 60;
    const overStartY = -40;
    const overCurrentX = 75;
    const overCurrentY = -20;
    const overContentX = (overStartX - overSavedTx) / overSavedScale;
    const overContentY = (overStartY - overSavedTy) / overSavedScale;

    const overResult = computePinchTransform({
      savedScale: overSavedScale,
      savedTx: overSavedTx,
      savedTy: overSavedTy,
      startFocalOffsetX: overStartX,
      startFocalOffsetY: overStartY,
      currentFocalOffsetX: overCurrentX,
      currentFocalOffsetY: overCurrentY,
      gestureScale: 2, // raw 6 -> rubber-banded 4.5
    });

    expect(overResult.scale).toBeCloseTo(4.5, 6);
    expect(overResult.scale * overContentX + overResult.tx).toBeCloseTo(overCurrentX, 6);
    expect(overResult.scale * overContentY + overResult.ty).toBeCloseTo(overCurrentY, 6);

    // Under-zoom below minScale (1)
    const underStartX = -80;
    const underStartY = 50;
    const underResult = computePinchTransform({
      savedScale: 1,
      savedTx: 0,
      savedTy: 0,
      startFocalOffsetX: underStartX,
      startFocalOffsetY: underStartY,
      currentFocalOffsetX: underStartX,
      currentFocalOffsetY: underStartY,
      gestureScale: 0.4,
    });

    expect(underResult.scale).toBeGreaterThanOrEqual(0.7);
    expect(underResult.scale).toBeLessThan(1);
    expect(underResult.scale * underStartX + underResult.tx).toBeCloseTo(underStartX, 6);
    expect(underResult.scale * underStartY + underResult.ty).toBeCloseTo(underStartY, 6);
  });

  test('falls back to ratio = 1 safely when savedScale is non-positive', () => {
    const result = computePinchTransform({
      savedScale: 0,
      savedTx: 10,
      savedTy: -10,
      startFocalOffsetX: 20,
      startFocalOffsetY: 30,
      currentFocalOffsetX: 50,
      currentFocalOffsetY: 10,
      gestureScale: 2,
    });

    expect(result.scale).toBe(0.7);
    expect(result.tx).toBe(40); // 50 - (20 - 10) * 1
    expect(result.ty).toBe(-30); // 10 - (30 - -10) * 1
  });
});

describe('computeDoubleTapTransform', () => {
  test('resets to 1x center whenever currentScale > LIGHTBOX_ZOOM_EPSILON', () => {
    expect(
      computeDoubleTapTransform({
        currentScale: 2.5,
        tapX: 120,
        tapY: 300,
        containerWidth: 390,
        containerHeight: 844,
        contentWidth: 390,
        contentHeight: 844,
      }),
    ).toEqual({ scale: 1, tx: 0, ty: 0, zoomed: false });

    expect(
      computeDoubleTapTransform({
        currentScale: LIGHTBOX_ZOOM_EPSILON + 0.001,
        tapX: 10,
        tapY: 10,
        containerWidth: 390,
        containerHeight: 844,
        contentWidth: 390,
        contentHeight: 844,
      }),
    ).toEqual({ scale: 1, tx: 0, ty: 0, zoomed: false });
  });

  test('zooms in when currentScale is 1 or exactly at LIGHTBOX_ZOOM_EPSILON', () => {
    const atOne = computeDoubleTapTransform({
      currentScale: 1,
      tapX: 195,
      tapY: 422,
      containerWidth: 390,
      containerHeight: 844,
      contentWidth: 390,
      contentHeight: 844,
    });
    expect(atOne).toEqual({ scale: LIGHTBOX_DOUBLE_TAP_SCALE, tx: 0, ty: 0, zoomed: true });

    const atEpsilon = computeDoubleTapTransform({
      currentScale: LIGHTBOX_ZOOM_EPSILON,
      tapX: 195,
      tapY: 422,
      containerWidth: 390,
      containerHeight: 844,
      contentWidth: 390,
      contentHeight: 844,
    });
    expect(atEpsilon).toEqual({ scale: LIGHTBOX_DOUBLE_TAP_SCALE, tx: 0, ty: 0, zoomed: true });
  });

  test('zooms toward the tapped focal point without shifting the tapped pixel', () => {
    const containerWidth = 400;
    const containerHeight = 800;
    const tapX = 300; // focalX = +100
    const tapY = 250; // focalY = -150
    const focalX = tapX - containerWidth / 2;
    const focalY = tapY - containerHeight / 2;

    const result = computeDoubleTapTransform({
      currentScale: 1,
      tapX,
      tapY,
      containerWidth,
      containerHeight,
      contentWidth: 400,
      contentHeight: 800,
    });

    expect(result.zoomed).toBe(true);
    expect(result.scale).toBe(2.5);
    expect(result.tx).toBeCloseTo(-150, 6);
    expect(result.ty).toBeCloseTo(225, 6);

    // Tapped pixel remains fixed under the finger
    expect(result.scale * focalX + result.tx).toBeCloseTo(focalX, 6);
    expect(result.scale * focalY + result.ty).toBeCloseTo(focalY, 6);
  });

  test('clamps double-tap translation to legal pan bounds for letterboxed landscape images', () => {
    // 16:9 image (390x219.375) in 390x844 viewport
    // At 2.5x: width=975 (maxX=292.5), height=548.4375 (<=844 -> maxY=0)
    const result = computeDoubleTapTransform({
      currentScale: 1,
      tapX: 380,
      tapY: 50, // tap near top-right corner
      containerWidth: 390,
      containerHeight: 844,
      contentWidth: 390,
      contentHeight: 219.375,
    });

    const bounds = getZoomPanBounds(390, 844, 390, 219.375, 2.5);
    expect(result.zoomed).toBe(true);
    expect(result.scale).toBe(2.5);
    expect(Math.abs(result.tx)).toBeLessThanOrEqual(bounds.maxX);
    expect(result.tx).toBeCloseTo(-277.5, 6); // (380 - 195) * (1 - 2.5) = -277.5, inside [-292.5, 292.5]
    expect(result.ty).toBe(0); // clamped to maxY = 0
  });

  test('clamps double-tap translation near pillarboxed portrait image edge to prevent black gaps', () => {
    // Narrow portrait image (200x800) in 400x800 viewport
    // At 2.5x: width=500 -> maxX = (500 - 400) / 2 = 50
    const result = computeDoubleTapTransform({
      currentScale: 1,
      tapX: 300, // focalX = +100 -> rawTx = -150, must clamp to -50
      tapY: 400,
      containerWidth: 400,
      containerHeight: 800,
      contentWidth: 200,
      contentHeight: 800,
    });

    expect(result).toEqual({
      scale: 2.5,
      tx: -50,
      ty: 0,
      zoomed: true,
    });
  });

  test('supports custom targetScale and clamps it into [LIGHTBOX_MIN_SCALE, LIGHTBOX_MAX_SCALE]', () => {
    const custom = computeDoubleTapTransform({
      currentScale: 1,
      tapX: 250,
      tapY: 400,
      containerWidth: 400,
      containerHeight: 800,
      contentWidth: 400,
      contentHeight: 800,
      targetScale: 3,
    });
    expect(custom).toEqual({ scale: 3, tx: -100, ty: 0, zoomed: true });

    const clampedHigh = computeDoubleTapTransform({
      currentScale: 1,
      tapX: 200,
      tapY: 400,
      containerWidth: 400,
      containerHeight: 800,
      contentWidth: 400,
      contentHeight: 800,
      targetScale: 9,
    });
    expect(clampedHigh.scale).toBe(LIGHTBOX_MAX_SCALE);

    const clampedLow = computeDoubleTapTransform({
      currentScale: 1,
      tapX: 200,
      tapY: 400,
      containerWidth: 400,
      containerHeight: 800,
      contentWidth: 400,
      contentHeight: 800,
      targetScale: 0.2,
    });
    expect(clampedLow.scale).toBe(LIGHTBOX_MIN_SCALE);
  });
});

describe('isPointOutsideContainedImage', () => {
  test('detects top/bottom letterbox bars vs image body for landscape images', () => {
    // 390x219.375 centered in 390x844 => top=312.3125, bottom=531.6875
    const base = {
      containerWidth: 390,
      containerHeight: 844,
      contentWidth: 390,
      contentHeight: 219.375,
    };

    // Top & bottom black backdrop areas
    expect(isPointOutsideContainedImage({ ...base, x: 195, y: 120 })).toBe(true);
    expect(isPointOutsideContainedImage({ ...base, x: 195, y: 312 })).toBe(true);
    expect(isPointOutsideContainedImage({ ...base, x: 195, y: 532 })).toBe(true);
    expect(isPointOutsideContainedImage({ ...base, x: 195, y: 760 })).toBe(true);

    // Center & exact boundary corners of the image body
    expect(isPointOutsideContainedImage({ ...base, x: 195, y: 422 })).toBe(false);
    expect(isPointOutsideContainedImage({ ...base, x: 0, y: 312.3125 })).toBe(false);
    expect(isPointOutsideContainedImage({ ...base, x: 390, y: 531.6875 })).toBe(false);
  });

  test('detects left/right pillarbox bars vs image body for narrow portrait images', () => {
    // 200x844 centered in 390x844 => left=95, right=295
    const base = {
      containerWidth: 390,
      containerHeight: 844,
      contentWidth: 200,
      contentHeight: 844,
    };

    expect(isPointOutsideContainedImage({ ...base, x: 40, y: 422 })).toBe(true);
    expect(isPointOutsideContainedImage({ ...base, x: 94.9, y: 422 })).toBe(true);
    expect(isPointOutsideContainedImage({ ...base, x: 295.1, y: 422 })).toBe(true);
    expect(isPointOutsideContainedImage({ ...base, x: 360, y: 422 })).toBe(true);

    expect(isPointOutsideContainedImage({ ...base, x: 95, y: 0 })).toBe(false);
    expect(isPointOutsideContainedImage({ ...base, x: 195, y: 422 })).toBe(false);
    expect(isPointOutsideContainedImage({ ...base, x: 295, y: 844 })).toBe(false);
  });

  test('returns false across the entire container when image fills container or uses unknown-size fallback', () => {
    const fallbackSize = computeContainedSize(390, 844, 0, 0);
    const base = {
      containerWidth: 390,
      containerHeight: 844,
      contentWidth: fallbackSize.width,
      contentHeight: fallbackSize.height,
    };

    expect(isPointOutsideContainedImage({ ...base, x: 0, y: 0 })).toBe(false);
    expect(isPointOutsideContainedImage({ ...base, x: 195, y: 422 })).toBe(false);
    expect(isPointOutsideContainedImage({ ...base, x: 390, y: 844 })).toBe(false);
  });

  test('returns false safely when dimensions or coordinates are invalid', () => {
    expect(
      isPointOutsideContainedImage({
        x: Number.NaN,
        y: 100,
        containerWidth: 390,
        containerHeight: 844,
        contentWidth: 390,
        contentHeight: 200,
      }),
    ).toBe(false);

    expect(
      isPointOutsideContainedImage({
        x: 10,
        y: 10,
        containerWidth: 390,
        containerHeight: 844,
        contentWidth: 0,
        contentHeight: 200,
      }),
    ).toBe(false);
  });
});
