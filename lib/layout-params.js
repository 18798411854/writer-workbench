'use strict';
const fs = require('fs');

function createLayoutParams(deps) {
  const hw = deps.hw;
  const getConfig = deps.getConfig;      // 返回当前 config 对象
  const sanitizeStyle = deps.sanitizeStyle;

  function num(v, dflt) {
    const n = Number(v);
    return Number.isFinite(n) ? n : dflt;
  }

  function buildStyle(body) {
    let st;
    const profile = body.profile || getConfig().style.profile || 'natural';
    if (typeof profile === 'string' && profile.endsWith('.json') && fs.existsSync(profile)) {
      st = hw.resolveStyle(profile);
    } else {
      st = hw.resolveStyle(['neat', 'natural', 'casual', 'messy'].includes(profile) ? profile : 'natural');
    }
    Object.assign(st, sanitizeStyle(body.overrides || {}));

    st.size = Math.max(3, Math.min(14, num(body.size, num(getConfig().style.size, 6))));
    st.lineSpacing = Math.max(1.1, Math.min(2.6, num(body.lineSpacing, num(getConfig().style.lineSpacing, 1.7))));
    // 手写习惯：行尾不追求绝对对齐，段首起笔也允许细微差别
    st.lineRightLoose = Math.max(num(st.lineRightLoose, 0), 0.18);
    st.docRightWave = Math.max(num(st.docRightWave, 0), 0.30);
    st.paraIndentJitter = Math.max(num(st.paraIndentJitter, 0), 0.25);
    if (body.speed !== undefined) st.speed = Math.max(600, Math.min(6000, num(body.speed, st.speed)));
    // 起笔/收笔的减速会让实际平均速度只有滑块值的约七成，这里整体校准一次
    st.speed = Math.min(7000, st.speed * 1.45);
    if (body.fatigue !== undefined) st.fatigue = Math.max(0, Math.min(1, num(body.fatigue, st.fatigue)));

    return st;
  }

  function normMarginSet(src, fallback) {
    const m = src && typeof src === 'object' && !Array.isArray(src) ? src : {};
    const f = Math.max(0, Math.min(150, num(fallback, 2)));
    const pick = (v) => Math.max(0, Math.min(150, num(v, f)));
    return { top: pick(m.top), bottom: pick(m.bottom), left: pick(m.left), right: pick(m.right) };
  }

  // 多页纸张：每个对象对应一页，最后一项沿用到之后所有页
  function normPageProfiles(src, paperW, paperH, fallbackMargin) {
    if (!Array.isArray(src) || !src.length) return null;
    const out = [];
    for (const raw of src.slice(0, 20)) {
      if (!raw || typeof raw !== 'object') continue;
      const pw = Math.max(40, num(raw.paperW, paperW));
      const ph = Math.max(40, num(raw.paperH, paperH));
      const mg = raw.margins && typeof raw.margins === 'object' ? raw.margins : raw;
      out.push({ paperW: pw, paperH: ph, ...normMarginSet(mg, fallbackMargin) });
    }
    return out.length ? out : null;
  }

  function buildOpt(body) {
    const restMargin = Math.max(0, num(body.margin, num(getConfig().style.margin, 2)));
    const paperW = Math.max(40, num(body.paperW, num(getConfig().style.paperW, 210)));
    const paperH = Math.max(40, num(body.paperH, num(getConfig().style.paperH, 297)));
    // 四边留白：优先取 margins，旧配置只有统一的 margin 时四边相同
    const margins = body.margins && typeof body.margins === 'object'
      ? normMarginSet(body.margins, restMargin)
      : { top: restMargin, bottom: restMargin, left: restMargin, right: restMargin };
    // 首页可单独设四边留白，也可单独设纸张尺寸（samePaper === false）
    const firstSrc = body.firstPage && typeof body.firstPage === 'object' ? body.firstPage : null;
    const firstSamePaper = !firstSrc || firstSrc.samePaper !== false;
    const first = firstSrc && firstSrc.enabled !== false ? {
      paperW: firstSamePaper ? paperW : Math.max(40, num(firstSrc.paperW, paperW)),
      paperH: firstSamePaper ? paperH : Math.max(40, num(firstSrc.paperH, paperH)),
      ...normMarginSet(firstSrc.margins, restMargin),
    } : null;
    // 显式传入的多页纸张优先；最后一项用于之后所有页
    const pageProfiles = normPageProfiles(body.pageProfiles, paperW, paperH, restMargin);
    const activeProfiles = pageProfiles || (first
      ? [{ ...first }, { paperW, paperH, ...margins }]
      : [{ paperW, paperH, ...margins }]);
    // 未指定折行宽度时按最宽一页的版心兜底，引擎会按每页自己的版心再收紧
    let widthDefault = 0;
    for (const p of activeProfiles) {
      widthDefault = Math.max(widthDefault, p.paperW - (p.left || 0) - (p.right || 0) - 2);
    }
    widthDefault = Math.max(0, widthDefault);
    const noWidth = body.width === undefined || body.width === null || body.width === '';
    // 下笔加重：在机器已校准的落笔深度上再压深一点（mm）
    const press = Math.max(0, Math.min(1, num(body.penPressure, 0)));
    // 落笔/抬笔后的停留（秒）：落笔后等墨触纸，抬笔后等笔尖离纸再空走。
    // 默认 0.08 / 0.05，可由机器配置或请求体覆盖，设 0 关闭。
    const cfgMachine = getConfig().machine || {};
    const dwellDown = Math.max(0, Math.min(1, num(body.dwellDown, num(cfgMachine.dwellDown, 0.08))));
    const dwellUp = Math.max(0, Math.min(1, num(body.dwellUp, num(cfgMachine.dwellUp, 0.05))));
    return {
      width: noWidth ? widthDefault : Math.max(0, num(body.width, widthDefault)),
      minStep: 0.02,
      minStroke: 0.35,
      penUp: num(getConfig().machine.penUp, 0),
      penDown: num(getConfig().machine.penDown, 4) + press,
      softLanding: body.softLanding === undefined ? true : !!body.softLanding,
      dwellDown,
      dwellUp,
      zFeed: num(getConfig().machine.zFeed, 10000),
      travel: num(getConfig().machine.jogFeed, 4000),
      margin: margins.left,
      margins,
      paperW,
      paperH,
      // 排版引擎按页取配置：一项对应一页，最后一项用于其余所有页
      pageProfiles: activeProfiles,
      seed: body.seed === null || body.seed === undefined || body.seed === '' ? null : body.seed,
      flipY: !!body.flipY,
      mirrorX: !!body.mirrorX,
      mirrorY: !!body.mirrorY,
      chem: !!body.chem,
      autoFormula: body.autoFormula !== false,
      origin: [0, 0],
    };
  }

  function applyStyleParams(st, opt) {
    // 运笔动态参数由风格控制：起收笔减速、笔画内笔压变化
    opt.entryEase = st.entryEase;
    opt.exitEase = st.exitEase;
    opt.easeLen = st.easeLen;
    opt.zDrift = st.zDrift;
    opt.cornerSlow = st.cornerSlow;
    opt.dirPressure = st.dirPressure;
    // 起收笔压力渐变与速度节奏
    opt.entryTaper = st.entryTaper;
    opt.liftTaper = st.liftTaper;
    opt.speedWave = st.speedWave;
    opt.lengthSpeed = st.lengthSpeed;
    // 这一轮的真实感参数：顿笔、笔压-速度、转折提笔、出锋、空走弧线等
    opt.size = st.size;
    opt.entryPress = st.entryPress;
    opt.pressureSpeed = st.pressureSpeed;
    opt.curvePressure = st.curvePressure;
    opt.exitFlare = st.exitFlare;
    opt.dotPress = st.dotPress;
    opt.longStrokeLift = st.longStrokeLift;
    opt.penUpJitter = st.penUpJitter;
    opt.travelArc = st.travelArc;
    opt.punctPause = st.punctPause;
    // 这一轮新增：竖画提锋/横画顿笔、中段加压、转折抖动、曲率减速、磨损等
    opt.verticalTaper = st.verticalTaper;
    opt.horizStop = st.horizStop;
    opt.crossPress = st.crossPress;
    opt.cornerZJitter = st.cornerZJitter;
    opt.midAccel = st.midAccel;
    opt.curvatureFeed = st.curvatureFeed;
    opt.strokeFeedWander = st.strokeFeedWander;
    opt.lineBreathFeed = st.lineBreathFeed;
    opt.liftByLength = st.liftByLength;
    opt.travelSlow = st.travelSlow;
    opt.wear = st.wear;
    opt.inkFade = st.inkFade;
    opt.entryHold = st.entryHold;
    opt.exitRelease = st.exitRelease;
    // 第三批：笔压曲线、加减速、墨色与机械细节
    opt.pressureCurve = st.pressureCurve;
    opt.pressureNoise = st.pressureNoise;
    opt.speedNoise = st.speedNoise;
    opt.accelRamp = st.accelRamp;
    opt.decelRamp = st.decelRamp;
    opt.cornerDip = st.cornerDip;
    opt.entryBlob = st.entryBlob;
    opt.zSlew = st.zSlew;
    opt.feedFloor = st.feedFloor;
    opt.feedSlew = st.feedSlew;
    opt.charFirstSlow = st.charFirstSlow;
    opt.charLastSlow = st.charLastSlow;
    opt.lineMidSlow = st.lineMidSlow;
    opt.refillEvery = st.refillEvery;
    opt.refillAmount = st.refillAmount;
    opt.inkStartBias = st.inkStartBias;
    opt.inkEndBias = st.inkEndBias;
    opt.inkPulse = st.inkPulse;
    opt.dryPatch = st.dryPatch;
    opt.wearTrend = st.wearTrend;
    opt.pressureWander = st.pressureWander;
    opt.zByX = st.zByX;
    opt.thinAtEnd = st.thinAtEnd;
    opt.zBySpeed = st.zBySpeed;
    opt.foldBump = st.foldBump;
    opt.pageInkReset = st.pageInkReset;
    opt.zLag = st.zLag;
    opt.motorRipple = st.motorRipple;
    opt.backlash = st.backlash;
    opt.penFlex = st.penFlex;
    opt.jerkLimit = st.jerkLimit;
    opt.feedQuantize = st.feedQuantize;
    opt.liftQuantize = st.liftQuantize;
    // 第四批：起收笔压力、纸边墨色、运笔随机与机械细节
    opt.lineEndLift = st.lineEndLift;
    opt.dotPressVar = st.dotPressVar;
    opt.pressRamp = st.pressRamp;
    opt.entryDip = st.entryDip;
    opt.exitRise = st.exitRise;
    opt.midSlow = st.midSlow;
    opt.shortRush = st.shortRush;
    opt.cornerFeedVar = st.cornerFeedVar;
    opt.curveFeedNoise = st.curveFeedNoise;
    opt.strokeFeedTrend = st.strokeFeedTrend;
    opt.travelJitter = st.travelJitter;
    opt.zStepMax = st.zStepMax;
    opt.edgeTaper = st.edgeTaper;
    opt.inkWaveX = st.inkWaveX;
    opt.inkWaveY = st.inkWaveY;
    opt.inkPageStart = st.inkPageStart;
    opt.inkPageEnd = st.inkPageEnd;
    opt.inkBloom = st.inkBloom;
    opt.inkThinFast = st.inkThinFast;
    opt.inkDarkSlow = st.inkDarkSlow;
    opt.inkEndPool = st.inkEndPool;
    opt.inkStrokeLen = st.inkStrokeLen;
    opt.inkTrendWave = st.inkTrendWave;
    opt.feedAccel = st.feedAccel;
    opt.axisBacklashY = st.axisBacklashY;
    opt.dirPressureY = st.dirPressureY;
    opt.travelMin = st.travelMin;
    opt.penUpFast = st.penUpFast;
    opt.zLandingSlow = st.zLandingSlow;
    opt.speedJitterLow = st.speedJitterLow;
    opt.zCurve = st.zCurve;
    // 第五批：短笔起收笔、速度压力与机械输出
    opt.entryPressShortGuard = st.entryPressShortGuard;
    opt.exitLiftShortGuard = st.exitLiftShortGuard;
    opt.exitFlareShortGuard = st.exitFlareShortGuard;
    opt.shortRushLimit = st.shortRushLimit;
    opt.cjkFeedSlew = st.cjkFeedSlew;
    opt.landingZSteps = st.landingZSteps;
    opt.liftZSteps = st.liftZSteps;
    opt.zLagShortGuard = st.zLagShortGuard;
    opt.pressureSpeedShortGuard = st.pressureSpeedShortGuard;
    opt.feedSlewShortGuard = st.feedSlewShortGuard;
    opt.endZStepGuard = st.endZStepGuard;
    opt.dotPressureCeiling = st.dotPressureCeiling;
    opt.zLagFeedAdapt = st.zLagFeedAdapt;
    opt.travelArcLimit = st.travelArcLimit;
    opt.travelArcShortGuard = st.travelArcShortGuard;
    opt.repeatXYGuard = st.repeatXYGuard;
    opt.travelBoundaryGuard = st.travelBoundaryGuard;
    opt.penUpCeiling = st.penUpCeiling;
  }

  function pickSeed(opt, fallback) {
    const s = opt.seed;
    if (s !== null && s !== undefined && s !== '') return s;
    return hw.hash32(String(fallback));
  }

  // Word 里常在中文与英文/数字之间手打空格（如「1 号」「缓冲溶液 pH 的计算」）。
  // 排版引擎本身会按中英混排自动留白，这些空格叠加上去会显得字距过大，导入时统一去掉。
  const CJK_RANGE = '\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff';
  const CJK_LATIN_SPACE = new RegExp(
    `([${CJK_RANGE}])[ \\t]+(?=[A-Za-z0-9])|([A-Za-z0-9])[ \\t]+(?=[${CJK_RANGE}])`,
    'g'
  );

  function tidySpaces(value, options) {
    // 严格导入模式原样保留中英文/数字之间手打的空格与制表符
    if (options && options.strict) return String(value == null ? '' : value);
    return String(value == null ? '' : value).replace(CJK_LATIN_SPACE, '$1$2');
  }

  function tidyBlock(block, options) {
    if (!block || typeof block !== 'object') return block;
    if (block.type === 'table') {
      const table = block.table && typeof block.table === 'object' ? block.table : {};
      const cells = Array.isArray(table.cells)
        ? table.cells.map((row) => (Array.isArray(row) ? row.map((cell) => tidySpaces(cell, options)) : row))
        : table.cells;
      return { ...block, table: { ...table, cells } };
    }
    if (typeof block.text === 'string') return { ...block, text: tidySpaces(block.text, options) };
    return block;
  }

  function tidyBlocks(blocks, options) {
    return (Array.isArray(blocks) ? blocks : []).map((b) => tidyBlock(b, options));
  }

  return { num, normMarginSet, normPageProfiles, buildStyle, buildOpt, applyStyleParams, pickSeed, tidySpaces, tidyBlock, tidyBlocks, CJK_LATIN_SPACE };
}

module.exports = { createLayoutParams };
