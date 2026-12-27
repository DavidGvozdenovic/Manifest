// F2A builder — ExtendScript (ES3). Builds an Illustrator document from an F2A-IR JSON file.
// Entry point: f2aBuild(pathToJson) -> JSON string { ok, created, warnings, error }.
// f2aConvert(json) converts colors with Illustrator's color settings for the plugin preview.

$.evalFile(new File($.fileName).parent.fsName + '/bleed.jsx');

var F2A = (function () {
  var KAPPA = 0.5522847498;
  var EPS = 1e-6;

  var doc, opts, assetDir, warnings, created, dx, dy, fontIndex, metricsCache, firstArtboard, pageFill;

  // ---------- utils ----------

  function warn(msg) {
    warnings.push(msg);
  }

  function readJSON(path) {
    var f = new File(path);
    f.encoding = 'UTF-8';
    if (!f.open('r')) throw new Error('Cannot open ' + path);
    var s = f.read();
    f.close();
    return eval('(' + s + ')');
  }

  function quote(s) {
    return '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n|\r/g, '\\n') + '"';
  }

  function toJSON(v) {
    if (v === null || v === undefined) return 'null';
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    if (typeof v === 'string') return quote(v);
    var parts = [], k;
    if (v instanceof Array) {
      for (k = 0; k < v.length; k++) parts.push(toJSON(v[k]));
      return '[' + parts.join(',') + ']';
    }
    for (k in v) if (v.hasOwnProperty(k)) parts.push(quote(k) + ':' + toJSON(v[k]));
    return '{' + parts.join(',') + '}';
  }

  /** Figma space (y down, export origin) -> Illustrator document space (y up). */
  function X(x) {
    return x + dx;
  }
  function Y(y) {
    return -(y + dy);
  }
  function P(x, y) {
    return [X(x), Y(y)];
  }

  // ---------- color ----------

  function rgb(c) {
    var col = new RGBColor();
    col.red = Math.round(c.r * 255);
    col.green = Math.round(c.g * 255);
    col.blue = Math.round(c.b * 255);
    return col;
  }

  function hex2(v) {
    var s = Math.round(v).toString(16).toUpperCase();
    return s.length < 2 ? '0' + s : s;
  }

  function hexOf(c) {
    return '#' + hex2(c.r * 255) + hex2(c.g * 255) + hex2(c.b * 255);
  }

  var swatches;

  /** Solid paint -> Illustrator color. Mapped CMYK colors become global (or spot) swatches. */
  function paintColor(paint) {
    if (opts.colorMode === 'RGB' || !paint.cmyk) return rgb(paint.color);
    var k = paint.cmyk;
    var name = paint.swatch || hexOf(paint.color);
    var key = name + '|' + k.join(',') + '|' + !!paint.spot;
    var spot = swatches[key];
    if (!spot) {
      spot = doc.spots.add();
      var cmyk = new CMYKColor();
      cmyk.cyan = k[0];
      cmyk.magenta = k[1];
      cmyk.yellow = k[2];
      cmyk.black = k[3];
      spot.color = cmyk;
      spot.colorType = paint.spot ? ColorModel.SPOT : ColorModel.PROCESS;
      try {
        spot.name = name;
      } catch (e) {
        spot.name = name + ' ' + k.join('/');
      }
      swatches[key] = spot;
    }
    var color = new SpotColor();
    color.spot = spot;
    color.tint = 100;
    return color;
  }

  var BLEND = {
    MULTIPLY: 'MULTIPLY', SCREEN: 'SCREEN', OVERLAY: 'OVERLAY', DARKEN: 'DARKEN', LIGHTEN: 'LIGHTEN',
    COLOR_DODGE: 'COLORDODGE', COLOR_BURN: 'COLORBURN', HARD_LIGHT: 'HARDLIGHT', SOFT_LIGHT: 'SOFTLIGHT',
    DIFFERENCE: 'DIFFERENCE', EXCLUSION: 'EXCLUSION', HUE: 'HUE', SATURATION: 'SATURATIONBLEND',
    COLOR: 'COLORBLEND', LUMINOSITY: 'LUMINOSITY'
  };

  function applyCommon(item, n) {
    item.name = n.name;
    if (n.opacity < 1) item.opacity = item.opacity * n.opacity;
    var mode = BLEND[n.blendMode];
    if (mode) item.blendingMode = BlendModes[mode];
  }

  function finish(item, n) {
    if (!n.visible) item.hidden = true;
    if (n.locked) item.locked = true;
    created++;
  }

  // ---------- geometry ----------

  function hasHandles(sp) {
    for (var i = 0; i < sp.points.length; i++) {
      var p = sp.points[i];
      if (Math.abs(p[2] - p[0]) > EPS || Math.abs(p[3] - p[1]) > EPS || Math.abs(p[4] - p[0]) > EPS || Math.abs(p[5] - p[1]) > EPS) return true;
    }
    return false;
  }

  function addSubpath(container, sp) {
    var path = container.pathItems.add();
    var i, p;
    if (!hasHandles(sp)) {
      var pts = [];
      for (i = 0; i < sp.points.length; i++) pts.push(P(sp.points[i][0], sp.points[i][1]));
      path.setEntirePath(pts);
    } else {
      for (i = 0; i < sp.points.length; i++) {
        p = sp.points[i];
        var pp = path.pathPoints.add();
        pp.anchor = P(p[0], p[1]);
        pp.leftDirection = P(p[2], p[3]);
        pp.rightDirection = P(p[4], p[5]);
        pp.pointType = PointType.CORNER;
      }
    }
    path.closed = sp.closed;
    return path;
  }

  /** Rounded rectangle as cubic points, clockwise from the top-left corner (y down). */
  function roundedRectSubpath(r, radii) {
    var max = Math.min(r.w, r.h) / 2;
    var corners = [
      { c: [r.x, r.y], u: [0, -1], v: [1, 0], rad: radii[0] },
      { c: [r.x + r.w, r.y], u: [1, 0], v: [0, 1], rad: radii[1] },
      { c: [r.x + r.w, r.y + r.h], u: [0, 1], v: [-1, 0], rad: radii[2] },
      { c: [r.x, r.y + r.h], u: [-1, 0], v: [0, -1], rad: radii[3] }
    ];
    var points = [];
    for (var i = 0; i < 4; i++) {
      var k = corners[i], rad = Math.min(k.rad || 0, max);
      if (rad <= EPS) {
        points.push([k.c[0], k.c[1], k.c[0], k.c[1], k.c[0], k.c[1]]);
        continue;
      }
      var a1 = [k.c[0] - k.u[0] * rad, k.c[1] - k.u[1] * rad];
      var a2 = [k.c[0] + k.v[0] * rad, k.c[1] + k.v[1] * rad];
      var h = rad * KAPPA;
      points.push([a1[0], a1[1], a1[0], a1[1], a1[0] + k.u[0] * h, a1[1] + k.u[1] * h]);
      points.push([a2[0], a2[1], a2[0] - k.v[0] * h, a2[1] - k.v[1] * h, a2[0], a2[1]]);
    }
    return { closed: true, points: points };
  }

  function isRounded(radii) {
    return radii && (radii[0] > EPS || radii[1] > EPS || radii[2] > EPS || radii[3] > EPS);
  }

  /** Draws a rect or geometry shape. Returns a PathItem or CompoundPathItem. */
  function drawShape(container, shape) {
    if (shape.rect) {
      if (!isRounded(shape.radii)) return container.pathItems.rectangle(Y(shape.rect.y), X(shape.rect.x), shape.rect.w, shape.rect.h);
      return addSubpath(container, roundedRectSubpath(shape.rect, shape.radii));
    }
    var geo = shape.geometry, total = 0, i, j;
    for (i = 0; i < geo.length; i++) total += geo[i].subpaths.length;
    if (total === 1) {
      for (i = 0; i < geo.length; i++) {
        if (geo[i].subpaths.length) {
          var single = addSubpath(container, geo[i].subpaths[0]);
          single.evenodd = geo[i].evenodd;
          return single;
        }
      }
    }
    var compound = container.compoundPathItems.add();
    for (i = 0; i < geo.length; i++) {
      for (j = 0; j < geo[i].subpaths.length; j++) {
        var p = addSubpath(compound, geo[i].subpaths[j]);
        p.evenodd = geo[i].evenodd;
      }
    }
    return compound;
  }

  /** Paths whose style must be set (a compound path is styled through its members). */
  function styleTargets(item) {
    if (item.typename !== 'CompoundPathItem') return [item];
    var out = [];
    for (var i = 0; i < item.pathItems.length; i++) out.push(item.pathItems[i]);
    return out;
  }

  // ---------- paint ----------

  var CAP = { NONE: 'BUTTENDCAP', ROUND: 'ROUNDENDCAP', SQUARE: 'PROJECTINGENDCAP' };
  var JOIN = { MITER: 'MITERENDJOIN', ROUND: 'ROUNDENDJOIN', BEVEL: 'BEVELENDJOIN' };

  function setFill(item, paint) {
    var t = styleTargets(item);
    for (var i = 0; i < t.length; i++) {
      if (paint) {
        t[i].filled = true;
        t[i].fillColor = paintColor(paint);
      } else t[i].filled = false;
    }
  }

  function fitLinearStops(stops, start, span) {
    function sample(at, position) {
      var right = 0;
      while (right < stops.length - 1 && stops[right].position < at) right++;
      var b = stops[right], a = stops[Math.max(0, right - 1)];
      var mix = b.position === a.position ? 1 : Math.max(0, Math.min(1, (at - a.position) / (b.position - a.position)));
      function lerp(x, y) { return x + (y - x) * mix; }
      var s = { position: position, opacity: lerp(a.opacity, b.opacity), color: {
        r: lerp(a.color.r, b.color.r), g: lerp(a.color.g, b.color.g), b: lerp(a.color.b, b.color.b) } };
      if (a.cmyk && b.cmyk) {
        s.cmyk = [];
        for (var c = 0; c < 4; c++) s.cmyk.push(lerp(a.cmyk[c], b.cmyk[c]));
      }
      return s;
    }
    var result = [sample(start, 0)];
    for (var i = 0; i < stops.length; i++) {
      var s = stops[i], pos = (s.position - start) / span;
      if (pos > EPS && pos < 1 - EPS) result.push({ position: pos, opacity: s.opacity, color: s.color, cmyk: s.cmyk });
    }
    result.push(sample(start + span, 1));
    return result;
  }

  function makeGradient(stops, type) {
    var gr = doc.gradients.add();
    gr.type = type;
    while (gr.gradientStops.length < stops.length) gr.gradientStops.add();
    var i, gs;
    for (i = 0; i < stops.length; i++) {
      gs = gr.gradientStops[i];
      gs.rampPoint = Math.max(0, Math.min(100, stops[i].position * 100));
      if (i > 0 && gs.rampPoint <= gr.gradientStops[i - 1].rampPoint) gs.rampPoint = Math.min(100, gr.gradientStops[i - 1].rampPoint + 0.1);
      gs.color = rawColor({ type: 'solid', color: stops[i].color, opacity: stops[i].opacity, cmyk: stops[i].cmyk });
      try {
        gs.opacity = Math.max(0, Math.min(100, stops[i].opacity * 100));
      } catch (e) {}
    }
    while (gr.gradientStops.length > stops.length) gr.gradientStops[gr.gradientStops.length - 1].remove();
    var gc = new GradientColor();
    gc.gradient = gr;
    return gc;
  }

  /** Linear fill along the Figma direction. Radial fills go through radialDisc. */
  function setGradientFill(item, paint) {
    var stops = paint.stops || [];
    if (stops.length < 2) {
      setFill(item, stops[0] ? { type: 'solid', color: stops[0].color, opacity: stops[0].opacity, cmyk: stops[0].cmyk } : null);
      return;
    }
    var x0 = X(paint.from[0]), y0 = Y(paint.from[1]);
    var x1 = X(paint.to[0]), y1 = Y(paint.to[1]);
    var ddx = x1 - x0, ddy = y1 - y0;
    var len = Math.sqrt(ddx * ddx + ddy * ddy);
    if (len < EPS) len = 1;
    var angle = (Math.atan2(ddy, ddx) * 180) / Math.PI;
    // Illustrator ignores GradientColor.angle and always paints left to right across the object.
    // Turn the object so that direction is horizontal, apply the fill, then turn it back with the fill.
    var turned = false;
    if (Math.abs(angle) > 0.05) {
      try {
        item.rotate(-angle, true, true, true, true, Transformation.DOCUMENTORIGIN);
        turned = true;
      } catch (eTurn) {}
    }
    var box = item.geometricBounds;
    var theta = turned ? -angle * Math.PI / 180 : 0;
    var startX = x0 * Math.cos(theta) - y0 * Math.sin(theta);
    var span = box[2] - box[0];
    if (span > EPS) stops = fitLinearStops(stops, (box[0] - startX) / len, span / len);
    var gc = makeGradient(stops, GradientType.LINEAR);
    var t = styleTargets(item);
    for (var i = 0; i < t.length; i++) {
      t[i].filled = true;
      t[i].fillColor = gc;
    }
    if (turned) {
      try {
        item.rotate(angle, true, true, true, true, Transformation.DOCUMENTORIGIN);
      } catch (eBack) {}
    }
  }

  /**
   * Radial fill. Illustrator ignores the center and radius given to a script and fits the gradient to
   * the object, so the gradient goes on a disc of the right size and place, clipped by the shape.
   */
  function radialDisc(container, paint, bounds) {
    var cx = X(paint.from[0]), cy = Y(paint.from[1]);
    var ax = X(paint.to[0]) - cx, ay = Y(paint.to[1]) - cy;
    var bx = -ay, by = ax;
    if (paint.side) {
      bx = X(paint.side[0]) - cx;
      by = Y(paint.side[1]) - cy;
    }
    var det = ax * by - ay * bx, reach = 1, i;
    if (Math.abs(det) < EPS) return null;
    // Grow the disc until it covers the shape; the last color continues outward as in Figma.
    for (i = 0; i < 4; i++) {
      var px = bounds[i % 2 ? 2 : 0] - cx, py = bounds[i < 2 ? 1 : 3] - cy;
      var u = (px * by - py * bx) / det, v = (ax * py - ay * px) / det;
      reach = Math.max(reach, Math.sqrt(u * u + v * v) * 1.001);
    }
    var stops = [];
    for (i = 0; i < paint.stops.length; i++) {
      var s = paint.stops[i];
      stops.push({ position: s.position / reach, color: s.color, opacity: s.opacity, cmyk: s.cmyk });
    }
    var disc = container.pathItems.ellipse(100, -100, 200, 200);
    disc.stroked = false;
    disc.filled = true;
    disc.fillColor = makeGradient(stops, GradientType.RADIAL);
    var m = app.getIdentityMatrix();
    m.mValueA = ax * reach / 100;
    m.mValueB = ay * reach / 100;
    m.mValueC = bx * reach / 100;
    m.mValueD = by * reach / 100;
    m.mValueTX = cx;
    m.mValueTY = cy;
    disc.transform(m, true, true, true, true, 1, Transformation.DOCUMENTORIGIN);
    return disc;
  }

  function hasRadial(paints) {
    for (var i = 0; i < paints.length; i++) if (paints[i].type === 'radial' && paints[i].stops.length > 1) return true;
    return false;
  }

  function applyFill(item, paint) {
    if (!paint) setFill(item, null);
    else if (paint.type === 'linear' || paint.type === 'radial') setGradientFill(item, paint);
    else if (paint.type === 'solid') setFill(item, paint);
    else setFill(item, null);
  }

  function setStroke(item, stroke, name) {
    var t = styleTargets(item);
    var cap = stroke ? CAP[stroke.cap] : null;
    var join = stroke ? JOIN[stroke.join] : null;
    for (var i = 0; i < t.length; i++) {
      if (!stroke) {
        t[i].stroked = false;
        continue;
      }
      t[i].stroked = true;
      t[i].strokeColor = paintColor(stroke.paint);
      t[i].strokeWidth = stroke.weight;
      if (cap) t[i].strokeCap = StrokeCap[cap];
      if (join) t[i].strokeJoin = StrokeJoin[join];
      t[i].strokeMiterLimit = Math.max(1, stroke.miterLimit);
      if (stroke.dashes.length) t[i].strokeDashes = stroke.dashes;
    }
  }

  function solids(paints) {
    var out = [];
    for (var i = 0; i < paints.length; i++) if (paints[i].type === 'solid') out.push(paints[i]);
    return out;
  }

  function grads(paints) {
    var out = [];
    for (var i = 0; i < paints.length; i++) if (paints[i].type === 'linear' || paints[i].type === 'radial') out.push(paints[i]);
    return out;
  }

  function hasImage(paints) {
    for (var i = 0; i < paints.length; i++) if (paints[i].type === 'image') return true;
    return false;
  }

  function placeImage(container, paint, name) {
    var f = new File(assetDir + '/' + paint.ref);
    if (!f.exists) {
      warn(name + ': image file missing (' + paint.ref + ')');
      return null;
    }
    var item = container.placedItems.add();
    item.file = f;
    item.width = paint.rect.w;
    item.height = paint.rect.h;
    item.position = P(paint.rect.x, paint.rect.y);
    if (paint.corners && paint.rect.w > EPS && paint.rect.h > EPS) {
      var c = paint.corners, matrix = app.getIdentityMatrix();
      matrix.mValueA = (c[1][0] - c[0][0]) / paint.rect.w;
      matrix.mValueB = -(c[1][1] - c[0][1]) / paint.rect.w;
      matrix.mValueC = -(c[2][0] - c[0][0]) / paint.rect.h;
      matrix.mValueD = (c[2][1] - c[0][1]) / paint.rect.h;
      item.transform(matrix, true, true, true, true, 100, Transformation.TOPLEFT);
    }
    item.name = name;
    if (paint.opacity < 1) item.opacity = paint.opacity * 100;
    if (opts.embedImages) {
      try {
        item.embed();
      } catch (e) {
        warn(name + ': image left linked (' + e.message + ')');
      }
    }
    return item;
  }

  function shapeIsOpen(shape) {
    if (!shape || shape.rect || !shape.geometry) return false;
    var closed = false;
    var i, j, subs;
    for (i = 0; i < shape.geometry.length; i++) {
      subs = shape.geometry[i].subpaths;
      for (j = 0; j < subs.length; j++) if (subs[j].closed) closed = true;
    }
    return !closed;
  }

  /**
   * Draws a shape with its fills and strokes.
   * Simple case: one path. With images or several fills: a clip group
   * (fill layers + image + clip path), plus a stroke path on top.
   */
  function paintedShape(container, shape, fills, strokes, name) {
    var solidFills = solids(fills);
    var gradientFills = grads(fills);
    var stroke = strokes.length ? strokes[strokes.length - 1] : null;
    if (strokes.length > 1) {
      var stack = container.groupItems.add();
      if (fills.length) paintedShape(stack, shape, fills, [], name);
      for (var si = 0; si < strokes.length; si++) paintedShape(stack, shape, [], [strokes[si]], name);
      return stack;
    }
    // A line has no interior. Inside/outside would clip the stroke away (menu rules).
    if (stroke && stroke.align !== 'CENTER' && shapeIsOpen(shape)) {
      stroke = { paint: stroke.paint, weight: stroke.weight, align: 'CENTER', cap: stroke.cap, join: stroke.join, miterLimit: stroke.miterLimit, dashes: stroke.dashes };
    }

    if (!hasImage(fills) && !hasRadial(fills) && solidFills.length + gradientFills.length <= 1 && (!stroke || stroke.align === 'CENTER')) {
      var item = drawShape(container, shape);
      var fill = gradientFills[0] || solidFills[0] || null;
      applyFill(item, fill);
      setStroke(item, stroke, name);
      if (fill && fill.opacity < 1) {
        if (stroke) warn(name + ': fill opacity also applied to stroke');
        item.opacity = fill.opacity * 100;
      } else if (!fill && stroke && stroke.paint.opacity < 1) {
        item.opacity = stroke.paint.opacity * 100;
      } else if (fill && stroke && stroke.paint.opacity < 1) {
        warn(name + ': stroke opacity is not transferred');
      }
      return item;
    }

    // Offset the centerline by half the width and keep the actual Illustrator stroke editable.
    if (!fills.length && stroke) {
      var edge = drawShape(container, shape);
      applyFill(edge, null);
      setAlignedStroke(edge, stroke, name);
      return edge;
    }

    var outer = stroke ? container.groupItems.add() : container;
    var clip = outer.groupItems.add();
    clip.name = name;
    var mask = drawShape(clip, shape);
    for (var i = 0; i < fills.length; i++) {
      var p = fills[i];
      if (p.type === 'image') placeImage(clip, p, name);
      else {
        var layer = null;
        if (hasRadial([p])) layer = radialDisc(clip, p, mask.geometricBounds);
        if (!layer) {
          layer = drawShape(clip, shape);
          applyFill(layer, p);
          setStroke(layer, null, name);
        }
        if (p.opacity < 1) layer.opacity = p.opacity * 100;
      }
    }
    makeClipping(clip, mask);
    if (!stroke) return clip;

    var line = drawShape(outer, shape);
    applyFill(line, null);
    setAlignedStroke(line, stroke, name);
    outer.name = name;
    return outer;
  }

  function setAlignedStroke(item, stroke, name) {
    setStroke(item, stroke, name);
    if (stroke.align !== 'CENTER') {
      var offset = stroke.weight / 2;
      if (stroke.align === 'INSIDE') offset = -offset;
      var join = stroke.join === 'ROUND' ? 0 : stroke.join === 'BEVEL' ? 1 : 2;
      item.applyEffect('<LiveEffect name="Adobe Offset Path"><Dict data="R ofst ' + offset +
        ' R mlim ' + Math.max(1, stroke.miterLimit || 4) + ' I jntp ' + join + ' "/></LiveEffect>');
    }
    item.opacity = stroke.paint.opacity * 100;
  }

  function makeClipping(group, mask) {
    var t = styleTargets(mask);
    var i;
    // Never leave clipping=true unless the group actually becomes a mask.
    // A lone clipping path is not a mask; it hides the artboard clip above it.
    for (i = 0; i < t.length; i++) {
      t[i].filled = false;
      t[i].stroked = false;
      t[i].clipping = false;
    }
    if (group.pageItems.length < 2) return;
    // An open path cannot clip. Leaving clipping=true on it blanks every mask above it (menu rules).
    for (i = 0; i < t.length; i++) if (t[i].closed === false) return;
    try {
      mask.zOrder(ZOrderMethod.BRINGTOFRONT);
    } catch (e0) {}
    if (t.length > 1 && clipWithCompound(group)) return;
    try {
      for (i = 0; i < t.length; i++) t[i].clipping = true;
      group.clipped = true;
    } catch (e) {
      warn('Clipping mask skipped (' + e.message + ')');
      for (i = 0; i < t.length; i++) t[i].clipping = false;
    }
  }

  /**
   * Scripts can only turn a single path into a mask. For letters, rings and other compound shapes
   * use the same command as Object > Clipping Mask > Make, which needs everything selected.
   */
  function clipWithCompound(group) {
    var states = [], i, item, done = false;
    try {
      app.selection = null;
      for (i = 0; i < group.pageItems.length; i++) {
        item = group.pageItems[i];
        states.push({ item: item, hidden: item.hidden, locked: item.locked });
        item.locked = false;
        item.hidden = false;
      }
      for (i = 0; i < states.length; i++) states[i].item.selected = true;
      app.executeMenuCommand('makeMask');
      done = group.clipped;
    } catch (e) {}
    try { app.selection = null; } catch (e1) {}
    for (i = 0; i < states.length; i++) {
      try {
        if (states[i].hidden) states[i].item.hidden = true;
        if (states[i].locked) states[i].item.locked = true;
      } catch (e2) {}
    }
    return done;
  }

  // ---------- text ----------

  function normFont(s) {
    return String(s).toLowerCase().replace(/[\s\-_]/g, '');
  }

  /**
   * Maps a font to its PostScript name; TextFont objects go stale while fonts load, so they are not cached.
   * Figma and Illustrator split "Loos ExtraWide Black" differently, so family and style are also joined.
   */
  function buildFontIndex() {
    fontIndex = {};
    var fonts = app.textFonts;
    for (var i = 0; i < fonts.length; i++) {
      var f = fonts[i];
      var key = normFont(f.family) + '|' + normFont(f.style);
      if (!fontIndex[key]) fontIndex[key] = f.name;
      key = normFont(f.family + f.style);
      if (!fontIndex[key]) fontIndex[key] = f.name;
    }
  }

  /** PostScript name of exactly this font, or null when Illustrator does not have it. */
  function exactFont(family, style) {
    if (!fontIndex) buildFontIndex();
    return fontIndex[normFont(family) + '|' + normFont(style)] || fontIndex[normFont(family + style)] || null;
  }

  var missingFonts = {};

  /** The exact font, or the closest installed one after a warning. */
  function findFont(family, style) {
    var name = exactFont(family, style);
    if (name) return name;
    var key = family + ' ' + style;
    var close = fontIndex[normFont(family) + '|regular'] || null;
    if (!missingFonts[key]) {
      missingFonts[key] = true;
      warn('Font ' + key + ' is not available in Illustrator; text uses ' + (close || 'the default font') + ' instead');
    }
    return close;
  }

  var failedFonts = {};

  function setFont(ca, name) {
    if (!name) return;
    for (var attempt = 0; attempt < 3; attempt++) {
      try {
        ca.textFont = app.textFonts.getByName(name);
        return;
      } catch (e) {
        $.sleep(150);
      }
    }
    failedFonts[name] = true;
  }

  var outlinedFonts = {};

  /** First font of a text that Illustrator cannot show, or null. */
  function unavailableFont(n) {
    for (var i = 0; i < n.runs.length; i++) {
      var run = n.runs[i];
      if (/^\s*$/.test(n.characters.slice(run.start, run.end))) continue;
      var name = exactFont(run.fontFamily, run.fontStyle);
      if (!name || failedFonts[name]) return run.fontFamily + ' ' + run.fontStyle;
    }
    return null;
  }

  /** Draws the letter shapes that came from Figma, so a missing font never changes the design. */
  function buildOutlines(container, n) {
    var g = container.groupItems.add();
    var halo = [], i, j;
    var strokes = n.strokes || [], rest = [];
    for (i = 0; i < strokes.length; i++) {
      var s = strokes[i];
      if (s.align === 'OUTSIDE') {
        halo.push({ paint: s.paint, weight: s.weight * 2, align: 'CENTER', cap: s.cap, join: s.join, miterLimit: s.miterLimit, dashes: s.dashes });
      } else rest.push(s);
    }
    var parts = [];
    for (i = 0; i < n.outlines.length; i++) parts.push(eval('(' + n.outlines[i].geometry + ')'));
    if (halo.length) {
      for (i = 0; i < parts.length; i++) paintedShape(g, { geometry: parts[i] }, [], halo, n.name).name = n.name + ' \u00B7 stroke';
    }
    for (i = 0; i < parts.length; i++) {
      var run = n.runs[n.outlines[i].run];
      if (!run || !run.fill) continue;
      if (rest.length) paintedShape(g, { geometry: parts[i] }, [run.fill], rest, n.name);
      else for (j = 0; j < parts[i].length; j++) paintedShape(g, { geometry: [parts[i][j]] }, [run.fill], [], n.name);
    }
    return g;
  }

  /** Ascent and descent of a font at a size, measured from a temporary point text. */
  function fontMetrics(container, font, size) {
    var key = (font || '?') + '@' + size;
    if (metricsCache[key]) return metricsCache[key];
    var t = container.textFrames.pointText([0, 0]);
    t.contents = 'Hg';
    var ca = t.textRange.characterAttributes;
    setFont(ca, font);
    ca.size = size;
    var b = t.geometricBounds; // [left, top, right, bottom]
    var m = { ascent: b[1], descent: -b[3] };
    t.remove();
    metricsCache[key] = m;
    return m;
  }

  function applyCase(s, mode) {
    if (mode === 'LOWER') return s.toLowerCase();
    if (mode === 'TITLE') return s.replace(/(^|\s)(\S)/g, function (all, sp, ch) { return sp + ch.toUpperCase(); });
    return s;
  }

  function aiText(s) {
    return s.replace(/\u2028/g, '\u0003').replace(/\r\n|\n/g, '\r');
  }

  // Record ranges in the string actually assigned to Illustrator (CRLF becomes one character).
  function prepareTextRuns(text, runs) {
    var contents = '', offsets = [0];
    for (var i = 0; i < runs.length; i++) {
      var run = runs[i];
      var start = run.start;
      if (start && text.charAt(start) === '\n' && text.charAt(start - 1) === '\r') start++;
      contents += aiText(applyCase(text.slice(start, run.end), run.textCase));
      offsets.push(contents.length);
    }
    return { contents: contents, offsets: offsets };
  }

  var JUSTIFY = { LEFT: 'LEFT', CENTER: 'CENTER', RIGHT: 'RIGHT', JUSTIFIED: 'FULLJUSTIFYLASTLINELEFT' };

  /** Live text, or Figma's letter shapes when a font is unavailable and the user wants the look kept. */
  function buildTextOrOutlines(container, n) {
    var keepLook = n.outlines && n.outlines.length && opts.missingFont !== 'substitute';
    var missing = keepLook ? unavailableFont(n) : null;
    if (!missing) {
      var live = buildText(container, n);
      // A listed font can still refuse to load; Illustrator then silently leaves its default font.
      missing = keepLook ? unavailableFont(n) : null;
      if (!missing || !live) return live;
      live.remove();
    }
    outlinedFonts[missing] = (outlinedFonts[missing] || 0) + 1;
    return buildOutlines(container, n);
  }

  function buildText(container, n) {
    var runs = n.runs, i;
    if (!runs.length) return null;
    var first = runs[0];
    var firstFont = findFont(first.fontFamily, first.fontStyle);
    var metrics = fontMetrics(container, firstFont, first.fontSize);
    var lineHeight = first.lineHeight !== null ? first.lineHeight : metrics.ascent + metrics.descent;
    // Figma centers the glyph box (ascent + descent) inside the line height.
    var baseline = (lineHeight - (metrics.ascent + metrics.descent)) / 2 + metrics.ascent;

    var prepared = prepareTextRuns(n.characters, runs);

    var r = n.rect, tf;
    var point = n.autoResize === 'WIDTH_AND_HEIGHT';
    if (n.textPath) {
      var guide = addSubpath(container, n.textPath.curve);
      guide.filled = false;
      guide.stroked = false;
      tf = container.textFrames.pathText(guide);
      tf.startTValue = n.textPath.start;
    } else if (point) {
      // ExtendScript mis-parses nested ternaries.
      var ax = r.x;
      if (n.alignH === 'CENTER') ax = r.x + r.w / 2;
      else if (n.alignH === 'RIGHT') ax = r.x + r.w;
      tf = container.textFrames.pointText(P(ax, r.y + baseline));
    } else {
      // Extra height keeps the last line from going overset when Illustrator metrics differ slightly.
      // TRUNCATE and NONE stay in the box; HEIGHT gets slack so the last line is not overset.
      var slack = n.autoResize === 'HEIGHT' || n.alignV !== 'TOP' ? lineHeight : 0;
      var box = container.pathItems.rectangle(Y(r.y), X(r.x), r.w, r.h + slack);
      tf = container.textFrames.areaText(box);
      tf.firstBaseline = FirstBaselineType.BASELINEFIXED;
      tf.firstBaselineMin = baseline;
    }
    tf.contents = prepared.contents;
    setFont(tf.story.textRange.characterAttributes, firstFont);
    tf.story.textRange.characterAttributes.size = first.fontSize;

    var para = tf.textRange.paragraphAttributes;
    para.justification = Justification[JUSTIFY[n.alignH] || 'LEFT'];
    para.spaceAfter = n.paragraphSpacing || 0;
    figmaLineBreaks(para);

    for (i = 0; i < runs.length; i++) {
      var run = runs[i];
      if (prepared.offsets[i + 1] <= prepared.offsets[i]) continue;
      // A story range includes overset text while an area frame is being styled and reflowing.
      var range = tf.story.textRange;
      range.end = prepared.offsets[i + 1];
      range.start = prepared.offsets[i];
      var ca = range.characterAttributes;
      var font = findFont(run.fontFamily, run.fontStyle);
      setFont(ca, font);
      ca.size = run.fontSize;
      ca.tracking = Math.round((run.letterSpacing / run.fontSize) * 1000);
      ca.autoLeading = false;
      if (run.lineHeight !== null) ca.leading = run.lineHeight;
      else {
        var rm = fontMetrics(container, font, run.fontSize);
        ca.leading = rm.ascent + rm.descent;
      }
      if (run.fill) ca.fillColor = paintColor(run.fill);
      else ca.fillColor = new NoColor();
      if (run.textCase === 'UPPER') ca.capitalization = FontCapsOption.ALLCAPS;
      else if (run.textCase === 'SMALL_CAPS' || run.textCase === 'SMALL_CAPS_FORCED') ca.capitalization = FontCapsOption.SMALLCAPS;
      if (run.decoration === 'UNDERLINE') ca.underline = true;
      if (run.decoration === 'STRIKETHROUGH') ca.strikeThrough = true;
    }
    if (n.lists) indentLists(tf, prepared.contents, n.lists);
    if (!n.textPath) autoLeading(tf, n, prepared.contents);
    if (!point && !n.textPath && n.autoResize === 'NONE' && n.alignV !== 'TOP') {
      var paragraphs = prepared.contents.split('\r').length;
      var free = r.h - tf.lines.length * lineHeight - (paragraphs - 1) * (n.paragraphSpacing || 0);
      if (n.alignV === 'CENTER') free = free / 2;
      // Text taller than its box cannot start above it, so it stays at the top.
      if (free > 0) tf.firstBaselineMin = baseline + free;
    }
    textOpacity(tf, n);

    var m = n.matrix;
    if (!n.textPath && (Math.abs(m[1]) > EPS || Math.abs(m[2]) > EPS || m[0] < 0 || m[3] < 0)) {
      var mat = app.getIdentityMatrix();
      mat.mValueA = m[0];
      mat.mValueB = -m[1];
      mat.mValueC = -m[2];
      mat.mValueD = m[3];
      var before = point ? null : tf.textPath.pathPoints[0].anchor;
      tf.transform(mat, true, true, true, true, 1, Transformation.TOPLEFT);
      if (before) {
        var after = tf.textPath.pathPoints[0].anchor;
        tf.translate(before[0] - after[0], before[1] - after[1]);
      }
    }
    if (n.ink && !n.textPath && !unavailableFont(n)) alignInk(tf, n);
    return strokeText(container, tf, n);
  }

  /**
   * Figma fills each line with full-width spaces and only stretches them when justifying. Illustrator
   * may also squeeze spaces, weigh whole paragraphs and hyphenate, which moves words to other lines.
   */
  function figmaLineBreaks(para) {
    var rules = [
      ['hyphenation', false], ['everyLineComposer', false],
      ['maximumWordSpacing', 1000], ['desiredWordSpacing', 100], ['minimumWordSpacing', 100],
      ['maximumLetterSpacing', 0], ['desiredLetterSpacing', 0], ['minimumLetterSpacing', 0],
      ['maximumGlyphScaling', 100], ['desiredGlyphScaling', 100], ['minimumGlyphScaling', 100]
    ];
    for (var i = 0; i < rules.length; i++) {
      try { para[rules[i][0]] = rules[i][1]; } catch (e) {}
    }
  }

  /**
   * Figma's automatic line height comes from tables a script cannot read, and it is a whole number.
   * The height of a text that hugs its lines gives it back exactly.
   */
  function autoLeading(tf, n, contents) {
    if (n.autoResize !== 'WIDTH_AND_HEIGHT' && n.autoResize !== 'HEIGHT') return;
    for (var i = 0; i < n.runs.length; i++) {
      var run = n.runs[i];
      if (run.lineHeight !== null || run.fontSize !== n.runs[0].fontSize || run.fontFamily !== n.runs[0].fontFamily) return;
    }
    var lines = tf.lines.length;
    if (lines < 2) return;
    var leading = (n.rect.h - (contents.split('\r').length - 1) * (n.paragraphSpacing || 0)) / lines;
    if (Math.abs(leading - Math.round(leading)) > 0.02 || leading < n.runs[0].fontSize * 0.7 || leading > n.runs[0].fontSize * 2.5) return;
    tf.story.textRange.characterAttributes.leading = Math.round(leading);
  }

  /** Moves live text so its letters land exactly where Figma draws them. Fonts report their baseline differently in the two apps. */
  function alignInk(tf, n) {
    var copy = null;
    try {
      copy = tf.duplicate().createOutline();
      var b = copy.geometricBounds;
      copy.remove();
      copy = null;
      var w = b[2] - b[0], h = b[1] - b[3], limit = n.runs[0].fontSize;
      var left = X(n.ink.x), top = Y(n.ink.y), sx = 0, sy;
      var m = n.matrix;
      var upright = Math.abs(m[1]) < EPS && Math.abs(m[2]) < EPS && m[3] > 0;
      if (Math.abs(w - n.ink.w) <= limit * 0.1 + n.ink.w * 0.01 && Math.abs(h - n.ink.h) <= limit * 0.1) {
        sx = left + n.ink.w / 2 - (b[0] + b[2]) / 2;
        sy = top - n.ink.h / 2 - (b[1] + b[3]) / 2;
      } else if (upright) sy = top - b[1];
      else return;
      // A larger distance means the letters differ, not the metrics.
      if (Math.abs(sx) > limit || Math.abs(sy) > limit) return;
      tf.translate(sx, sy);
    } catch (e) {
      try { if (copy) copy.remove(); } catch (e1) {}
    }
  }

  /** Hanging indents for list markers written as "marker TAB text". */
  function indentLists(tf, contents, lists) {
    var lines = contents.split('\r'), at = 0;
    for (var i = 0; i < lines.length; i++) {
      var list = lists[i];
      if (list && list.indent && lines[i].length) {
        var range = tf.story.textRange;
        range.end = at + lines[i].length;
        range.start = at;
        var para = range.paragraphAttributes;
        para.leftIndent = list.indent;
        para.firstLineIndent = -list.marker;
        var stop = new TabStopInfo();
        stop.alignment = TabStopAlignment.Left;
        stop.position = list.indent;
        para.tabStops = [stop];
      }
      at += lines[i].length + 1;
    }
  }

  /** Characters have no opacity of their own; one shared value can go on the whole text. */
  function textOpacity(tf, n) {
    var value = null;
    for (var i = 0; i < n.runs.length; i++) {
      var fill = n.runs[i].fill;
      if (!fill) continue;
      if (value === null) value = fill.opacity;
      else if (Math.abs(value - fill.opacity) > EPS) {
        warn(n.name + ': the text mixes color opacities; the first one was used');
        break;
      }
    }
    if (value !== null && value < 1) tf.opacity = value * 100;
  }

  /** Strokes on live text. An outside stroke is a second copy behind, so it never eats into the letters. */
  function strokeText(container, tf, n) {
    var strokes = n.strokes || [];
    if (!strokes.length) return tf;
    var item = tf, ca;
    for (var i = strokes.length - 1; i >= 0; i--) {
      var s = strokes[i];
      if (s.align === 'OUTSIDE') {
        if (item === tf) {
          item = container.groupItems.add();
          tf.move(item, ElementPlacement.PLACEATBEGINNING);
        }
        var back = tf.duplicate(item, ElementPlacement.PLACEATEND);
        back.name = n.name + ' \u00B7 stroke';
        back.opacity = s.paint.opacity * 100;
        ca = back.story.textRange.characterAttributes;
        ca.fillColor = new NoColor();
        ca.strokeColor = paintColor(s.paint);
        ca.strokeWeight = s.weight * 2;
      } else {
        if (s.align === 'INSIDE') warn(n.name + ': the inside text stroke is centered in Illustrator');
        ca = tf.story.textRange.characterAttributes;
        ca.strokeColor = paintColor(s.paint);
        ca.strokeWeight = s.weight;
      }
    }
    if (item !== tf) tf.name = n.name;
    return item;
  }

  // ---------- nodes ----------

  function buildNode(container, n) {
    try {
      buildNodeUnsafe(container, n);
    } catch (e) {
      warn('"' + n.name + '" skipped: ' + e.message + (e.line ? ' (line ' + e.line + ')' : ''));
    }
  }

  function buildNodeUnsafe(container, n) {
    var item;
    if (n.type === 'group') item = buildGroup(container, n);
    else if (n.type === 'rect') item = paintedShape(container, { rect: n.rect, radii: n.radii }, n.fills, n.strokes, n.name);
    else if (n.type === 'path') item = paintedShape(container, { geometry: n.geometry }, n.fills, n.strokes, n.name);
    else if (n.type === 'text') item = buildTextOrOutlines(container, n);
    else {
      warn('Unknown node type ' + n.type);
      return;
    }
    if (!item) return;
    // Current plugins send letter shapes instead of text. This is only for documents saved by older ones.
    if (n.type === 'text' && opts.outlineText && item.typename === 'TextFrame') {
      try { item = item.createOutline(); }
      catch (e) { warn(n.name + ': could not outline text; kept editable text'); }
    }
    applyCommon(item, n);
    finish(item, n);
  }

  function rawColor(paint) {
    if (opts.colorMode !== 'RGB' && paint.cmyk) {
      var cmyk = new CMYKColor();
      cmyk.cyan = paint.cmyk[0];
      cmyk.magenta = paint.cmyk[1];
      cmyk.yellow = paint.cmyk[2];
      cmyk.black = paint.cmyk[3];
      return cmyk;
    }
    return rgb(paint.color);
  }

  /** Process color for a gradient stop; must match the artboard fill, not a second RGB conversion. */
  function fadeInk() {
    var col = pageFill;
    if (col && col.typename === 'SpotColor' && col.spot) col = col.spot.color;
    if (col && (col.typename === 'CMYKColor' || col.typename === 'RGBColor' || col.typename === 'GrayColor')) {
      return col;
    }
    return null;
  }

  /** Photo fade: Illustrator ignores GradientColor.angle, so the overlay is built along the fade axis and rotated with its fill. */
  function addFadeOverlay(group, mask) {
    if (!mask.reveal) {
      warn('Fade mask: no solid color behind the photo, fade skipped');
      return;
    }
    var x0 = X(mask.from[0]), y0 = Y(mask.from[1]);
    var x1 = X(mask.to[0]), y1 = Y(mask.to[1]);
    var ddx = x1 - x0, ddy = y1 - y0;
    var len = Math.sqrt(ddx * ddx + ddy * ddy);
    if (len < EPS) return;
    var vx = -ddy / len, vy = ddx / len;
    var b = group.geometricBounds;
    var corners = [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]];
    var minP = 0, maxP = 0, i, proj;
    for (i = 0; i < 4; i++) {
      proj = (corners[i][0] - x0) * vx + (corners[i][1] - y0) * vy;
      if (proj < minP) minP = proj;
      if (proj > maxP) maxP = proj;
    }
    var half = Math.max(Math.abs(minP), Math.abs(maxP)) + 2;
    if (half < 1) half = 1;

    var r = group.pathItems.rectangle(half, 0, len, 2 * half);
    var gr = doc.gradients.add();
    gr.type = GradientType.LINEAR;
    var color = fadeInk() || rawColor(mask.reveal);
    var a = mask.stops[0], z = mask.stops[mask.stops.length - 1];
    gr.gradientStops[0].rampPoint = Math.max(0, Math.min(99, a.position * 100));
    gr.gradientStops[0].color = color;
    gr.gradientStops[0].opacity = (1 - a.opacity) * 100;
    gr.gradientStops[1].rampPoint = Math.max(gr.gradientStops[0].rampPoint + 0.1, Math.min(100, z.position * 100));
    gr.gradientStops[1].color = color;
    gr.gradientStops[1].opacity = (1 - z.opacity) * 100;
    var gc = new GradientColor();
    gc.gradient = gr;
    r.fillColor = gc;
    r.stroked = false;
    r.name = 'Fade';
    r.translate(x0, y0);
    r.rotate((Math.atan2(ddy, ddx) * 180) / Math.PI, true, true, true, true, Transformation.LEFT);
  }

  function buildGroup(container, n) {
    var g = container.groupItems.add();
    try {
      var frame = n.frame;
      var shape = null;
      if (frame && frame.rect) shape = { rect: frame.rect, radii: frame.radii };
      else if (frame) shape = { geometry: frame.geometry };

      if (shape && (n.fills.length || n.strokes.length)) {
        var bg = paintedShape(g, shape, n.fills, n.strokes, 'Background');
        bg.name = 'Background';
      }
      for (var i = 0; i < n.children.length; i++) buildNode(g, n.children[i]);
      if (n.opacityMask) addFadeOverlay(g, n.opacityMask);
      if (n.clipGeometry) makeClipping(g, drawShape(g, { geometry: n.clipGeometry }));
      else if (frame && frame.clip) makeClipping(g, drawShape(g, shape));
      return g;
    } catch (e) {
      try {
        g.remove();
      } catch (x) {}
      throw e;
    }
  }

  // ---------- document ----------

  function bleedOf(ab) {
    var l = ab.trim.x - ab.rect.x;
    var t = ab.trim.y - ab.rect.y;
    var r = ab.rect.x + ab.rect.w - (ab.trim.x + ab.trim.w);
    var b = ab.rect.y + ab.rect.h - (ab.trim.y + ab.trim.h);
    return [l, t, r, b];
  }

  function manualBleed() {
    return opts.bleedMm === null || opts.bleedMm === undefined ? null : (opts.bleedMm * 72) / 25.4;
  }

  /** Painted area of an artboard: the Figma frame, or trim plus the manual bleed. */
  function artboardArea(ab) {
    var b = manualBleed();
    if (b === null) return ab.rect;
    return { x: ab.trim.x - b, y: ab.trim.y - b, w: ab.trim.w + 2 * b, h: ab.trim.h + 2 * b };
  }

  function createDocument(artboards) {
    var first = artboards[0];
    var b = manualBleed();
    var bleed = b === null ? bleedOf(first) : [b, b, b, b];
    var space = opts.colorMode === 'RGB' ? DocumentColorSpace.RGB : DocumentColorSpace.CMYK;
    var preset = new DocumentPreset();
    preset.units = RulerUnits.Millimeters;
    preset.colorMode = space;
    preset.width = first.trim.w;
    preset.height = first.trim.h;
    var d = app.documents.addDocument(app.startupPresetsList[0], preset, false);
    if (bleed[0] < 0.01 && bleed[1] < 0.01 && bleed[2] < 0.01 && bleed[3] < 0.01) return d;
    try {
      var r = F2ABleed.apply(d, bleed, Folder.temp.fsName.replace(/\\/g, '/'));
      if (r.error) warn('Bleed could not be set (' + r.error + ')');
      return r.doc;
    } catch (e) {
      warn('Bleed could not be set (' + e.message + ')');
      return d;
    }
  }

  // Pack in page order around the center of the initial artboard (the canvas center).
  function layout(artboards, initialRect) {
    var gap = 60, areas = [], bestSize = Infinity, best, cols, i;
    for (i = 0; i < artboards.length; i++) {
      areas.push(artboardArea(artboards[i]));
    }
    for (cols = 1; cols <= areas.length; cols++) {
      var x = 0, y = 0, rowH = 0, width = 0, positions = [];
      for (i = 0; i < areas.length; i++) {
        if (i && i % cols === 0) {
          x = 0;
          y += rowH + gap;
          rowH = 0;
        }
        var area = areas[i], trim = artboards[i].trim;
        positions.push({ x: x + trim.x - area.x, y: y + trim.y - area.y });
        width = Math.max(width, x + area.w);
        rowH = Math.max(rowH, area.h);
        x += area.w + gap;
      }
      var height = y + rowH, size = Math.max(width, height);
      if (size < bestSize) {
        bestSize = size;
        best = { w: width, h: height, positions: positions };
      }
    }
    var left = (initialRect[0] + initialRect[2] - best.w) / 2;
    var top = (-initialRect[1] - initialRect[3] - best.h) / 2;
    for (i = 0; i < best.positions.length; i++) {
      best.positions[i].x += left;
      best.positions[i].y += top;
    }
    return best.positions;
  }

  function sortArtboards(list) {
    var copy = list.slice(0);
    copy.sort(function (a, b) {
      return Math.abs(a.rect.y - b.rect.y) > 1 ? a.rect.y - b.rect.y : a.rect.x - b.rect.x;
    });
    return copy;
  }

  // Reflect only artwork touching a missing bleed strip. Existing Figma bleed stays in place.
  function addBleedEdges(layer, source, frame, area) {
    var bleed = layer.groupItems.add();
    bleed.name = 'Bleed';
    bleed.zOrder(ZOrderMethod.SENDTOBACK);
    var xs = [area.x, Math.max(area.x, frame.x), Math.min(area.x + area.w, frame.x + frame.w), area.x + area.w];
    var ys = [area.y, Math.max(area.y, frame.y), Math.min(area.y + area.h, frame.y + frame.h), area.y + area.h];
    for (var row = 0; row < 3; row++) {
      for (var col = 0; col < 3; col++) {
        var rect = { x: xs[col], y: ys[row], w: xs[col + 1] - xs[col], h: ys[row + 1] - ys[row] };
        if ((col === 1 && row === 1) || rect.w <= EPS || rect.h <= EPS) continue;
        var m = app.getIdentityMatrix();
        if (col !== 1) { m.mValueA = -1; m.mValueTX = 2 * X(col === 0 ? frame.x : frame.x + frame.w); }
        if (row !== 1) { m.mValueD = -1; m.mValueTY = 2 * Y(row === 0 ? frame.y : frame.y + frame.h); }
        var x1 = m.mValueA * X(rect.x) + m.mValueTX, x2 = m.mValueA * X(rect.x + rect.w) + m.mValueTX;
        var y1 = m.mValueD * Y(rect.y) + m.mValueTY, y2 = m.mValueD * Y(rect.y + rect.h) + m.mValueTY;
        var tile = bleed.groupItems.add();
        for (var k = source.pageItems.length - 1; k >= 0; k--) {
          var item = source.pageItems[k];
          if (item.hidden) continue;
          var bounds = item.visibleBounds;
          if (bounds[2] <= Math.min(x1, x2) || bounds[0] >= Math.max(x1, x2) ||
              bounds[1] <= Math.min(y1, y2) || bounds[3] >= Math.max(y1, y2)) continue;
          item.duplicate(tile, ElementPlacement.PLACEATBEGINNING);
        }
        if (!tile.pageItems.length) { tile.remove(); continue; }
        tile.transform(m, true, true, true, true, 100, Transformation.DOCUMENTORIGIN);
        makeClipping(tile, drawShape(tile, { rect: rect, radii: [0, 0, 0, 0] }));
      }
    }
    if (!bleed.pageItems.length) bleed.remove();
  }

  function placeArtboard(ab, index, pos) {
    var rect = [pos.x, -pos.y, pos.x + ab.trim.w, -pos.y - ab.trim.h];
    try {
      var board = index === 0 ? doc.artboards[0] : doc.artboards.add(rect);
      if (!index) board.artboardRect = rect;
      board.name = ab.name;
    } catch (e) {
      throw new Error('Cannot place artboard ' + (index + 1) + ' (' + ab.name + ', ' +
        ab.trim.w + ' x ' + ab.trim.h + ' pt): ' + e.message);
    }
  }

  function buildArtboard(ab, index, pos) {
    doc.artboards.setActiveArtboardIndex(index);
    dx = pos.x - ab.trim.x;
    dy = pos.y - ab.trim.y;

    var layer = index === 0 ? doc.layers[0] : doc.layers.add();
    layer.name = ab.name;

    pageFill = null;
    var root = layer;
    var area = artboardArea(ab);
    var extend = manualBleed() > 0 && (area.x < ab.rect.x - EPS || area.y < ab.rect.y - EPS ||
      area.x + area.w > ab.rect.x + ab.rect.w + EPS || area.y + area.h > ab.rect.y + ab.rect.h + EPS);
    if (ab.clip || extend) {
      root = layer.groupItems.add();
      root.name = ab.name;
    }
    if (ab.fills.length) {
      var bg = paintedShape(root, { rect: ab.rect, radii: [0, 0, 0, 0] }, ab.fills, [], 'Background');
      bg.name = 'Background';
      var targets = styleTargets(bg);
      if (targets.length && targets[0].typename === 'PathItem' && targets[0].filled) pageFill = targets[0].fillColor;
    }
    for (var i = 0; i < ab.children.length; i++) buildNode(root, ab.children[i]);
    if (extend && root.pageItems.length) addBleedEdges(layer, root, ab.rect, area);
    if (ab.clip) {
      var clipArea = extend ? { x: Math.max(area.x, ab.rect.x), y: Math.max(area.y, ab.rect.y) } : area;
      if (extend) {
        clipArea.w = Math.min(area.x + area.w, ab.rect.x + ab.rect.w) - clipArea.x;
        clipArea.h = Math.min(area.y + area.h, ab.rect.y + ab.rect.h) - clipArea.y;
      }
      makeClipping(root, drawShape(root, { rect: clipArea, radii: [0, 0, 0, 0] }));
    }

    if (index > 0 && manualBleed() === null) {
      var b = bleedOf(ab), b0 = bleedOf(firstArtboard);
      for (var k = 0; k < 4; k++) {
        if (Math.abs(b[k] - b0[k]) > 0.01) {
          warn(ab.name + ': bleed differs from the first artboard; Illustrator has one bleed per document');
          break;
        }
      }
    }
  }

  function build(data, assetFolder) {
    warnings = [];
    created = 0;
    fontIndex = null;
    metricsCache = {};
    missingFonts = {};
    failedFonts = {};
    outlinedFonts = {};
    swatches = {};
    pageFill = null;
    opts = data.options;
    assetDir = assetFolder || data.assetDir;
    if (!data.artboards.length) throw new Error('No artboards in payload');

    var prevLevel = app.userInteractionLevel;
    app.userInteractionLevel = UserInteractionLevel.DONTDISPLAYALERTS;
    try {
      var artboards = sortArtboards(data.artboards);
      firstArtboard = artboards[0];
      doc = createDocument(artboards);
      try {
        doc.rasterEffectSettings.resolution = opts.ppi || 300;
      } catch (e) {
        warn('Raster PPI could not be set (' + e.message + ')');
      }
      app.coordinateSystem = CoordinateSystem.DOCUMENTCOORDINATESYSTEM;
      var positions = layout(artboards, doc.artboards[0].artboardRect);
      try {
        for (var p = 0; p < artboards.length; p++) placeArtboard(artboards[p], p, positions[p]);
      } catch (placementError) {
        doc.close(SaveOptions.DONOTSAVECHANGES);
        throw placementError;
      }
      for (var i = 0; i < artboards.length; i++) buildArtboard(artboards[i], i, positions[i]);
      doc.artboards.setActiveArtboardIndex(0);
      for (var font in outlinedFonts) {
        warn('Font ' + font + ' is not available in Illustrator: ' + outlinedFonts[font] +
          ' text layer(s) kept their exact look as outlines. Install the font and send again for editable text.');
      }
      var anyOutlined = false;
      for (var k in outlinedFonts) anyOutlined = true;
      for (var failed in failedFonts) {
        if (!anyOutlined) warn('Font ' + failed + ' could not be loaded by Illustrator');
      }
    } finally {
      app.userInteractionLevel = prevLevel;
    }
    return { ok: true, created: created, warnings: warnings, builderRevision: '2026-12-27.2' };
  }

  // ---------- color preview ----------

  function round1(v) {
    return Math.round(v * 10) / 10;
  }

  function hexToRgb(hex) {
    var n = parseInt(String(hex).replace('#', ''), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  function rgbHex(c) {
    return '#' + hex2(Math.max(0, Math.min(255, c[0]))) + hex2(Math.max(0, Math.min(255, c[1]))) + hex2(Math.max(0, Math.min(255, c[2])));
  }

  function convertSample(from, values, to) {
    return app.convertSampleColor(from, values, to, ColorConvertPurpose.defaultpurpose);
  }

  function rad(d) {
    return (d * Math.PI) / 180;
  }

  function deg(r) {
    var d = (r * 180) / Math.PI;
    return d < 0 ? d + 360 : d;
  }

  /** CIEDE2000 color difference between two Lab colors. */
  function deltaE00(p, q) {
    var L1 = p[0], a1 = p[1], b1 = p[2], L2 = q[0], a2 = q[1], b2 = q[2];
    var C1 = Math.sqrt(a1 * a1 + b1 * b1), C2 = Math.sqrt(a2 * a2 + b2 * b2);
    var Cm7 = Math.pow((C1 + C2) / 2, 7);
    var G = 0.5 * (1 - Math.sqrt(Cm7 / (Cm7 + 6103515625)));
    var a1p = a1 * (1 + G), a2p = a2 * (1 + G);
    var C1p = Math.sqrt(a1p * a1p + b1 * b1), C2p = Math.sqrt(a2p * a2p + b2 * b2);
    var h1p = C1p === 0 ? 0 : deg(Math.atan2(b1, a1p));
    var h2p = C2p === 0 ? 0 : deg(Math.atan2(b2, a2p));
    var dLp = L2 - L1, dCp = C2p - C1p, dhp = 0;
    if (C1p * C2p !== 0) {
      dhp = h2p - h1p;
      if (dhp > 180) dhp -= 360;
      else if (dhp < -180) dhp += 360;
    }
    var dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin(rad(dhp / 2));
    var Lpm = (L1 + L2) / 2, Cpm = (C1p + C2p) / 2, hpm = h1p + h2p;
    if (C1p * C2p !== 0) {
      if (Math.abs(h1p - h2p) <= 180) hpm = (h1p + h2p) / 2;
      else if (h1p + h2p < 360) hpm = (h1p + h2p + 360) / 2;
      else hpm = (h1p + h2p - 360) / 2;
    }
    var T = 1 - 0.17 * Math.cos(rad(hpm - 30)) + 0.24 * Math.cos(rad(2 * hpm)) + 0.32 * Math.cos(rad(3 * hpm + 6)) - 0.2 * Math.cos(rad(4 * hpm - 63));
    var dTheta = 30 * Math.exp(-Math.pow((hpm - 275) / 25, 2));
    var Cpm7 = Math.pow(Cpm, 7);
    var Rc = 2 * Math.sqrt(Cpm7 / (Cpm7 + 6103515625));
    var Sl = 1 + (0.015 * Math.pow(Lpm - 50, 2)) / Math.sqrt(20 + Math.pow(Lpm - 50, 2));
    var Sc = 1 + 0.045 * Cpm, Sh = 1 + 0.015 * Cpm * T;
    var Rt = -Math.sin(rad(2 * dTheta)) * Rc;
    var l = dLp / Sl, c = dCp / Sc, h = dHp / Sh;
    return Math.sqrt(l * l + c * c + h * h + Rt * c * h);
  }

  var MAX_INK = 300;

  function cmykLab(c) {
    return convertSample(ImageColorSpace.CMYK, c, ImageColorSpace.LAB);
  }

  /** Pattern search for the in-limit CMYK whose printed color is closest to the target Lab. */
  function optimize(start, target) {
    var best = start.slice(0), bestDe = deltaE00(cmykLab(best), target);
    var steps = [16, 8, 4, 2, 1];
    for (var s = 0; s < steps.length; s++) {
      var step = steps[s];
      for (var iter = 0; iter < 40; iter++) {
        var cand = null, candDe = bestDe - 0.01;
        for (var n = 1; n < 81; n++) {
          var c = [], sum = 0, ok = true;
          for (var k = 0, m = n; k < 4; k++, m = Math.floor(m / 3)) {
            var v = best[k] + ((m % 3) - 1) * step;
            if (v < 0 || v > 100) {
              ok = false;
              break;
            }
            c.push(v);
            sum += v;
          }
          if (!ok || sum > MAX_INK) continue;
          var de = deltaE00(cmykLab(c), target);
          if (de < candDe) {
            cand = c;
            candDe = de;
          }
        }
        if (!cand) break;
        best = cand;
        bestDe = candDe;
      }
    }
    return { cmyk: best, de: bestDe };
  }

  function roundInks(c) {
    var out = [], sum = 0, k;
    for (k = 0; k < 4; k++) {
      out.push(Math.round(c[k]));
      sum += out[k];
    }
    for (k = 2; sum > MAX_INK && k >= 0; k--) {
      var cut = Math.min(out[k], sum - MAX_INK);
      out[k] -= cut;
      sum -= cut;
    }
    return out;
  }

  /**
   * { rgb: ['#RRGGBB'], proof: [{ cmyk, hex }] } -> conversions with Illustrator's color settings.
   * rgb: closest printable CMYK (ICC conversion, then refined by search when it misses), gray, proof.
   * proof: on-screen preview of a CMYK value and its difference from the Figma color.
   */
  function convert(req) {
    var out = { rgb: [], proof: [] }, i;
    for (i = 0; i < (req.rgb || []).length; i++) {
      var hex = req.rgb[i];
      var rgbv = hexToRgb(hex);
      var target = convertSample(ImageColorSpace.RGB, rgbv, ImageColorSpace.LAB);
      var icc = roundInks(convertSample(ImageColorSpace.RGB, rgbv, ImageColorSpace.CMYK));
      var iccDe = deltaE00(cmykLab(icc), target);
      var best = iccDe > 1 ? optimize(icc, target) : { cmyk: icc, de: iccDe };
      var g = convertSample(ImageColorSpace.RGB, rgbv, ImageColorSpace.GrayScale);
      out.rgb.push({
        hex: hex,
        cmyk: best.cmyk,
        de: round1(best.de),
        icc: icc,
        iccDe: round1(iccDe),
        gray: round1(g[0]),
        proof: rgbHex(convertSample(ImageColorSpace.CMYK, best.cmyk, ImageColorSpace.RGB))
      });
    }
    for (i = 0; i < (req.proof || []).length; i++) {
      var p = req.proof[i];
      out.proof.push({
        proof: rgbHex(convertSample(ImageColorSpace.CMYK, p.cmyk, ImageColorSpace.RGB)),
        de: round1(deltaE00(cmykLab(p.cmyk), convertSample(ImageColorSpace.RGB, hexToRgb(p.hex), ImageColorSpace.LAB)))
      });
    }
    return out;
  }

  return {
    build: function (path, saveAi) {
      try {
        var data = readJSON(path);
        var destination;
        if (saveAi || data.output === 'save-ai') {
          destination = File.saveDialog('Save Illustrator document', '*.ai');
          if (!destination) return toJSON({ ok: true, cancelled: true });
          if (!/\.ai$/i.test(destination.name)) {
            destination = new File(destination.fsName + '.ai');
            if (destination.exists && !confirm('Replace ' + destination.name + '?')) {
              return toJSON({ ok: true, cancelled: true });
            }
          }
        }
        var result = build(data);
        if (destination) {
          var saveOptions = new IllustratorSaveOptions();
          saveOptions.pdfCompatible = true;
          saveOptions.embedLinkedFiles = true;
          doc.saveAs(destination, saveOptions);
          result.saved = destination.fsName;
        }
        return toJSON(result);
      } catch (e) {
        return toJSON({ ok: false, error: e.message + (e.line ? ' (line ' + e.line + ')' : ''), warnings: warnings || [] });
      }
    },
    buildDocument: build,
    convert: function (json) {
      try {
        var res = convert(eval('(' + json + ')'));
        res.ok = true;
        return toJSON(res);
      } catch (e) {
        return toJSON({ ok: false, error: e.message + (e.line ? ' (line ' + e.line + ')' : '') });
      }
    }
  };
})();

function f2aBuild(path, saveAi) {
  return F2A.build(path, saveAi);
}

function f2aConvert(json) {
  return F2A.convert(json);
}
