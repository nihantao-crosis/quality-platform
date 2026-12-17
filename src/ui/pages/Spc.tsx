/** SPC 控制图 ★深度实现 — 七种图型（X̄-R/X̄-S/I-MR/EWMA/CUSUM/P/C），
 * Nelson 判异（Shewhart 图）/ 限值判异（EWMA/CUSUM）/ 点选明细 /
 * 分阶段控制限（按分组列分段,Minitab Stages 语义）。 */
import { memo, useMemo, type CSSProperties } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useApp, type SpcType } from '../../store/appStore';
import { datasetWriteNotes, syncSpecForActiveMeasurement, useData } from '../../store/dataStore';
import {
  nf, evalRules, evalLimitedRules, RULE_DEFS, DEFAULT_RULE_K, ruleKDesc, ruleKValueError, ewmaSeries, cusumSeries, stagedXbar, stagedRange, resolveSpcStage,
  prepareSpcData, spcMeasurementColumnNames, spcRoleOptions, withSigmaMethod, dataDecimals, shewhartSigmaIssue,
  type NelsonRuleK, type NelsonRules, type RuleNo, type SpcDataLayout, type SpcPreparedData, type VarModel, type TextColumn,
  type PointRuleSummary, type SpcSigmaMethod, type PChartModel, type CChartModel,
} from '../../core';
import { CUSUM_K, cusumH, cusumParamsText, ewmaParamsText } from '../../core/advancedSpcParams';
import { ReportCard } from '../ReportCard';
import { spcReport } from '../reportData';
import { sameChartTokens, type ChartTokens } from '../tokens';
import { SPC_PAGE_DETAIL_ROWS, buildSpcViolationView, singlePointSummary, type SpcChartViolations } from './spcViolationView';
import { Card, KvRows, tabStyle, chipStyle } from '../common';
import { StrictNumberInput } from '../StrictNumberInput';
import { reportNum } from '../../platform/reportLabels';
import { ControlChart, type ControlChartProps } from '../charts/ControlChart';

const stageSelStyle: CSSProperties = {
  padding: '4px 8px', border: '1px solid #cfd5dd', borderRadius: 4,
  fontSize: 12, color: '#2a333f', background: '#fff', fontFamily: 'IBM Plex Mono,monospace',
};

const ruleKInputStyle: CSSProperties = {
  width: 46, padding: '3px 2px', border: '1px solid #cfd5dd', borderRadius: 4, textAlign: 'center',
  fontSize: 11.5, color: '#2a333f', background: '#fff', fontFamily: 'IBM Plex Mono,monospace',
};

/** 单个准则的 K 值输入:失焦/回车提交。
 * fix2609l G22a:type=text + 严格解析 + ruleKValueError 同口径校验——此前越界/非整数值交给 normalizeRuleK
 * 静默回落 Nelson 标准值(把 K2=7 改成 50 实际变成 9,用户毫不知情);现在非法时保留原串、就地显示原因,
 * 当前 K 不变。合法值写入后 store 规范化结果即生效值,编辑态之外无需同步 effect。 */
function RuleKInput({ ruleKey, value, onCommit, title }: {
  ruleKey: keyof NelsonRuleK;
  value: number;
  onCommit: (patch: Partial<NelsonRuleK>) => void;
  title: string;
}) {
  return (
    <StrictNumberInput
      label={title}
      title={title}
      value={value}
      commitOn="blur"
      validate={(v) => ruleKValueError(ruleKey, v)?.replace(/^k(\d)/, 'K$1') ?? null}
      onCommit={(v) => { if (v != null) onCommit({ [ruleKey]: v }); }}
      messageWidth={200}
      style={ruleKInputStyle}
    />
  );
}

interface ChartSpec {
  t: string;
  props: Omit<ControlChartProps, 'T' | 'violations' | 'sel' | 'onPoint' | 'ptLabel'>;
  main?: boolean;
  dec: number;
}

const LAYOUT_OPTIONS: Array<[SpcDataLayout, string]> = [
  ['auto', '自动识别（推荐）'],
  ['rows', '行式子组：一行一个子组'],
  ['stacked', '堆叠：测量值列 + 子组 ID'],
  ['columns', '列式子组：一列一个子组'],
  ['individuals', '单值列：I-MR'],
];

function SpcRolePanel({
  model, textCols, prepared, layout, valueColumn, subgroupColumn, onRoles, onTranspose,
}: {
  model: VarModel;
  textCols: TextColumn[];
  prepared: SpcPreparedData;
  layout: SpcDataLayout;
  valueColumn: string | null;
  subgroupColumn: string | null;
  onRoles: (patch: Partial<{ spcDataLayout: SpcDataLayout; spcValueCol: string | null; spcSubgroupCol: string | null }>) => void;
  onTranspose: () => void;
}) {
  const roles = spcRoleOptions(model, textCols);
  const measurementColumns = spcMeasurementColumnNames(model);
  return (
    <Card style={{ padding: '12px 16px', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
      <span style={{ fontSize: 12, color: '#687382', fontWeight: 700 }}>SPC 数据角色</span>
      <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: '#5b6472' }}>
        布局
        <select style={stageSelStyle} value={layout} onChange={(e) => onRoles({ spcDataLayout: e.target.value as SpcDataLayout })}>
          {LAYOUT_OPTIONS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
        </select>
      </label>
      <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: '#5b6472' }}>
        测量值列
        <select style={stageSelStyle} value={valueColumn ?? ''} onChange={(e) => onRoles({ spcValueCol: e.target.value || null })}>
          <option value="">自动 / 不适用</option>
          {measurementColumns.map((name, i) => <option key={name + i} value={name}>{name}</option>)}
        </select>
      </label>
      <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: '#5b6472' }}>
        子组 ID / 点标签
        <select style={stageSelStyle} value={subgroupColumn ?? ''} onChange={(e) => onRoles({ spcSubgroupCol: e.target.value || null })}>
          <option value="">自动 / 无</option>
          {roles.map((r, i) => <option key={r.ref + i} value={r.ref}>{r.name}（{r.kind === 'numeric' ? '数值' : '文本'}）</option>)}
        </select>
      </label>
      {prepared.layout === 'columns' && !prepared.error && (
        <button type="button" onClick={onTranspose} style={{ ...stageSelStyle, cursor: 'pointer', color: '#1f6fb2', borderColor: '#bcd6ee', fontWeight: 600 }}>
          转为行式工作表
        </button>
      )}
      <div style={{ flexBasis: '100%', fontSize: 11.5, lineHeight: 1.55, color: prepared.error ? '#c22f2f' : '#6f7885' }}>
        {prepared.error
          ? `角色配置错误：${prepared.error}`
          : `${layout === 'auto' ? `自动识别为「${prepared.layoutLabel}」。` : ''}${prepared.note}；变量：${prepared.variableName}`}
      </div>
    </Card>
  );
}

const TYPE_TABS: Array<[SpcType, string]> = [
  ['xbar-r', 'X̄-R'], ['xbar-s', 'X̄-S'], ['i-mr', 'I-MR'],
  ['ewma', 'EWMA'], ['cusum', 'CUSUM'], ['p', 'P 图'], ['c', 'C 图'],
];

const MAIN_CHART_LABEL: Record<SpcType, string> = {
  'xbar-r': 'X̄', 'xbar-s': 'X̄', 'i-mr': 'I', ewma: 'EWMA', cusum: 'CUSUM', p: 'P', c: 'C',
};

interface SpcPageInputs {
  prepared: SpcPreparedData;
  rawModel: VarModel;
  spcType: SpcType;
  spcSigmaMethod: SpcSigmaMethod;
  spcStageCol: string | null;
  spcRules: NelsonRules;
  spcRuleK: NelsonRuleK;
  spcShowZones: boolean;
  pModel: PChartModel;
  cModel: CChartModel;
}

/**
 * SPC 页全部 O(N) 派生(σ 方法、分阶段、EWMA/CUSUM、判异、有界明细、统计卡与结论卡)。
 * GAP-10-23:整体放进一个 useMemo,只随数据与分析设置变化重跑;toast/菜单开合/点选数据点
 * 都不再重算。判异明细走 pointRuleDetailLimit 有界通道,只物化列表显示的前 12 条,
 * 失控点数/点-准则命中数/按准则计数取引擎完整统计,与旧的全量展开逐项一致。
 */
export function computeSpcPageView({
  prepared, rawModel, spcType, spcSigmaMethod, spcStageCol, spcRules, spcRuleK, spcShowZones, pModel, cModel,
}: SpcPageInputs) {
  const M = withSigmaMethod(prepared.model ?? rawModel, spcSigmaMethod);
  const rCenterLabel = spcSigmaMethod === 'classic' ? 'R̄' : 'd₂σ̂';
  const sCenterLabel = spcSigmaMethod === 'classic' ? 'S̄' : 'c₄σ̂';
  const textCols = prepared.textCols;
  const detailOptions = { pointRuleDetailLimit: SPC_PAGE_DETAIL_ROWS };

  const means = M.subs.map((s) => s.mean);
  const subgroupLabels = prepared.subgroupLabels;
  const labelsFor = (length: number) => subgroupLabels.length === length ? subgroupLabels : undefined;
  // 批次720-A3:控制限标签位数由数据分辨率派生(Minitab 口径:均值类=数据位数+1,极差类=数据位数)。
  const dataDp = dataDecimals(M.hasSubgroups ? M.all : M.indiv);
  const meanDec = Math.min(dataDp + 1, 4);
  const rangeDec = Math.min(dataDp, 4);

  // 分阶段：选择一个文本列作为阶段变量（仅 X̄-R,需 ≥2 段）。阶段口径经 resolveSpcStage 与
  // 看板/保存记录/专项报告/通用导出同源解析(PLATFORM-21):校验失败或列不存在时本页同样拒绝出结论。
  const stageCol = spcStageCol == null ? -1 : textCols.findIndex((c) => c.name === spcStageCol);
  const canStage = M.hasSubgroups && textCols.length > 0;
  const stage = resolveSpcStage({
    stageColumn: spcStageCol, textCols, spcType: 'xbar-r', hasSubgroups: M.hasSubgroups, pointCount: M.k,
  });
  const stageError = stage.state === 'invalid' ? stage.reason : null;
  const staged =
    stage.state === 'active'
      ? {
          x: stagedXbar(M.subs.map((s) => s.vals), stage.labels, spcRules, spcSigmaMethod, spcRuleK, detailOptions),
          r: stagedRange(M.subs.map((s) => s.vals), stage.labels, spcRules, spcSigmaMethod, spcRuleK, detailOptions),
        }
      : null;
  // EWMA/CUSUM 数据源：子组均值（σ/√n）或单值序列
  const advData = M.hasSubgroups ? means : M.indiv;
  const advMu = M.hasSubgroups ? M.xbarbar : M.indMean;
  const advSigma = M.hasSubgroups ? M.sigmaChart / Math.sqrt(M.n) : M.iSig;
  const ewma = ewmaSeries(advData, advMu, advSigma);
  const cusumHValue = cusumH(M.hasSubgroups);
  const cusum = cusumSeries(advData, advMu, advSigma, CUSUM_K, cusumHValue);
  const variableName = prepared.variableName;
  const groupXLabel = prepared.xAxisLabel;
  const groupPointLabels = labelsFor(M.k);
  const indivPointLabels = labelsFor(M.indiv.length);
  const pMinN = pModel.pNs.reduce((value, n) => Math.min(value, n), Number.POSITIVE_INFINITY);
  const pMaxN = pModel.pNs.reduce((value, n) => Math.max(value, n), Number.NEGATIVE_INFINITY);
  const pMinUcl = pModel.pUcls.reduce((value, limit) => Math.min(value, limit), Number.POSITIVE_INFINITY);
  const pMaxUcl = pModel.pUcls.reduce((value, limit) => Math.max(value, limit), Number.NEGATIVE_INFINITY);
  const pMinLcl = pModel.pLcls.reduce((value, limit) => Math.min(value, limit), Number.POSITIVE_INFINITY);
  const pMaxLcl = pModel.pLcls.reduce((value, limit) => Math.max(value, limit), Number.NEGATIVE_INFINITY);
  const pNLabel = pModel.pVariableN ? `${pMinN}–${pMaxN}（逐批变化）` : String(pModel.pN);

  type SpecDef = {
    sub: string;
    charts: ChartSpec[];
    disabled?: boolean;
    shewhart: boolean; // Nelson 准则是否适用
    coreViol?: Set<number>; // 由 core 直接给出（EWMA/CUSUM/分阶段）
    coreSummary?: PointRuleSummary; // 分阶段:段内判异的有界统计
  };

  const specs: Record<SpcType, SpecDef> = {
    'xbar-r': {
      sub: staged
        ? `分阶段 · ${staged.x.segments.length} 段（按「${textCols[stageCol]?.name}」）· n = ${M.n}`
        : stageError
          ? `分阶段未运行：${stageError}`
          : `子组大小 n = ${M.n} · 均值-极差`,
      disabled: !M.hasSubgroups,
      shewhart: true,
      coreViol: staged ? staged.x.viol : undefined,
      coreSummary: staged ? staged.x.pointRuleSummary : undefined,
      charts: staged
        ? [
            {
              t: `${variableName} 的均值控制图 (X̄) · 分阶段`, main: true, dec: meanDec,
              props: {
                data: means, cl: M.xbarbar, ucl: M.uclX, lcl: M.lclX, clLabel: 'X̄', h: 250,
                zones: spcShowZones,
                xLabel: groupXLabel, yLabel: `${variableName} · 子组均值`, xLabels: groupPointLabels,
                clSeries: staged.x.clSeries, uclSeries: staged.x.uclSeries, lclSeries: staged.x.lclSeries,
                stepSeries: true, stageBoundaries: staged.x.boundaries,
                stageLabels: staged.x.segments.map((sg) => ({ at: Math.round((sg.start + sg.end) / 2), label: sg.label })),
              },
            },
            {
              t: `${variableName} 的极差控制图 (R) · 分阶段`, dec: rangeDec,
              props: {
                data: M.subs.map((s) => s.range), cl: M.rCl, ucl: M.uclR, lcl: M.lclR, clLabel: rCenterLabel, h: 210,
                zones: spcShowZones,
                xLabel: groupXLabel, yLabel: `${variableName} · 子组极差`, xLabels: groupPointLabels,
                clSeries: staged.r.clSeries, uclSeries: staged.r.uclSeries, lclSeries: staged.r.lclSeries,
                stepSeries: true, stageBoundaries: staged.r.boundaries,
              },
            },
          ]
        : [
            { t: `${variableName} 的均值控制图 (X̄)`, main: true, dec: meanDec, props: { data: means, cl: M.xbarbar, ucl: M.uclX, lcl: M.lclX, clLabel: 'X̄', zones: spcShowZones, h: 250, xLabel: groupXLabel, yLabel: `${variableName} · 子组均值`, xLabels: groupPointLabels } },
            { t: `${variableName} 的极差控制图 (R)`, dec: rangeDec, props: { data: M.subs.map((s) => s.range), cl: M.rCl, ucl: M.uclR, lcl: M.lclR, clLabel: rCenterLabel, zones: spcShowZones, h: 210, xLabel: groupXLabel, yLabel: `${variableName} · 子组极差`, xLabels: groupPointLabels } },
          ],
    },
    'xbar-s': {
      sub: `子组大小 n = ${M.n} · 均值-标准差`,
      disabled: !M.hasSubgroups,
      shewhart: true,
      charts: [
        { t: `${variableName} 的均值控制图 (X̄)`, main: true, dec: meanDec, props: { data: means, cl: M.xbarbar, ucl: M.uclXs, lcl: M.lclXs, clLabel: 'X̄', zones: spcShowZones, h: 250, xLabel: groupXLabel, yLabel: `${variableName} · 子组均值`, xLabels: groupPointLabels } },
        { t: `${variableName} 的标准差控制图 (S)`, dec: Math.min(dataDp + 2, 4), props: { data: M.svals, cl: M.sCl, ucl: M.uclS, lcl: M.lclS, clLabel: sCenterLabel, zones: spcShowZones, h: 210, xLabel: groupXLabel, yLabel: `${variableName} · 子组标准差`, xLabels: groupPointLabels } },
      ],
    },
    'i-mr': {
      sub: M.isDemo ? '单值 - 移动极差 · 演示序列' : '单值 - 移动极差 · 全部观测',
      shewhart: true,
      charts: [
        { t: `${variableName} 的单值控制图 (I)`, main: true, dec: meanDec, props: { data: M.indiv, cl: M.indMean, ucl: M.iUcl, lcl: M.iLcl, clLabel: 'X̄', zones: spcShowZones, h: 250, xLabel: prepared.layout === 'individuals' ? groupXLabel : '观测序号', yLabel: `${variableName} · 单值`, xLabels: indivPointLabels } },
        { t: `${variableName} 的移动极差图 (MR)`, dec: rangeDec, props: { data: M.mr.slice(1) as number[], cl: M.mrbar, ucl: M.mrUcl, lcl: 0, clLabel: 'MR̄', zones: spcShowZones, h: 210, xIndexOffset: 1, xLabel: prepared.layout === 'individuals' ? groupXLabel : '观测序号（MR 从第 2 个观测开始）', yLabel: `${variableName} · 移动极差`, xLabels: indivPointLabels?.slice(1) } },
      ],
    },
    ewma: {
      sub: ewma.unavailableReason ? 'EWMA · 不可判定（σ̂ 无有效变异）' : `EWMA · ${ewmaParamsText(ewma.lambda, ewma.L)} · 对小漂移敏感`,
      shewhart: false,
      coreViol: ewma.viol,
      charts: [
        { t: `${variableName} 的 EWMA 控制图（指数加权移动平均）`, main: true, dec: 4, props: { data: ewma.z, cl: ewma.cl, ucl: ewma.ucl[ewma.ucl.length - 1], lcl: ewma.lcl[ewma.lcl.length - 1], uclSeries: ewma.ucl, lclSeries: ewma.lcl, clLabel: 'μ₀', h: 300, xLabel: M.hasSubgroups ? groupXLabel : '观测序号', yLabel: `${variableName} · EWMA`, xLabels: labelsFor(advData.length) } },
      ],
    },
    cusum: {
      sub: cusum.unavailableReason ? 'CUSUM · 不可判定（σ̂ 无有效变异）' : `CUSUM · ${cusumParamsText(CUSUM_K, cusumHValue)} · 累积和`,
      shewhart: false,
      coreViol: cusum.viol,
      charts: [
        { t: `${variableName} 的 CUSUM 控制图（C⁺ 蓝 / C⁻ 品红）`, main: true, dec: 4, props: { data: cusum.cp, series2: cusum.cn, series2Label: 'C⁻', cl: 0, ucl: cusum.H, lcl: 0, clLabel: '0', h: 300, xLabel: M.hasSubgroups ? groupXLabel : '观测序号', yLabel: `${variableName} · 累积和`, xLabels: labelsFor(advData.length) } },
      ],
    },
    p: {
      sub: `不良率 · 样本量 n = ${pNLabel} · ${pModel.isDemo ? '演示数据' : pModel.name}`,
      shewhart: true,
      charts: [
        {
          t: `不良率控制图 (P) · ${pModel.name}`, main: true, dec: 3,
          props: {
            data: pModel.pprop, cl: pModel.pbar, ucl: pModel.pUcl, lcl: pModel.pLcl, clLabel: 'p̄',
            zones: spcShowZones && !pModel.pVariableN,
            uclSeries: pModel.pVariableN ? pModel.pUcls : undefined,
            lclSeries: pModel.pVariableN ? pModel.pLcls : undefined,
            h: 300, xLabel: '样本序号', yLabel: '样本不良率',
          },
        },
      ],
    },
    c: {
      sub: `单位缺陷数 · ${cModel.isDemo ? '演示数据' : cModel.name}`,
      shewhart: true,
      charts: [
        { t: `缺陷数控制图 (C) · ${cModel.name}`, main: true, dec: 1, props: { data: cModel.cdata, cl: cModel.cbar, ucl: cModel.cUcl, lcl: cModel.cLcl, clLabel: 'c̄', zones: spcShowZones, h: 300, xLabel: '检验单位序号', yLabel: '单位缺陷数' } },
      ],
    },
  };

  const effType: SpcType = specs[spcType].disabled ? 'i-mr' : spcType;
  const spec = specs[effType];
  // PLATFORM-21:分阶段校验失败时页面与保存记录/专项报告/看板同口径拒绝——不展示按全局限值
  // 退化出的控制图结论(否则屏幕「N 个失控点」与归档件「未分析」对不上)。
  const stageBlocked = effType === 'xbar-r' && stageError ? stageError : null;
  // CORE-08:σ̂=0/非有限时 EWMA/CUSUM 不可判定,与保存记录/专项报告同一原因文案。
  const advancedUnavailable = effType === 'ewma' ? ewma.unavailableReason : effType === 'cusum' ? cusum.unavailableReason : null;
  // CORE-08 残余:Shewhart X̄/I 图同一 σ̂ 守卫(evaluateSpcChartRules/看板/保存记录/报告同源)。
  // 分阶段按段内限值判异,不走全局 σ̂;分阶段被拒时整页已不出结论。
  const shewhartUnavailable = !staged && !stageBlocked && (effType === 'xbar-r' || effType === 'xbar-s' || effType === 'i-mr')
    ? shewhartSigmaIssue(M, effType)
    : null;
  const sigmaUnavailable = advancedUnavailable ?? shewhartUnavailable;
  const main = spec.charts.find((c) => c.main)!;

  let viol: Set<number>;
  let mainSummary: PointRuleSummary;
  if (sigmaUnavailable) {
    // 控制限塌缩:不判异、不出点(与看板/保存记录/报告一致),结论卡写「不可判定」。
    viol = new Set<number>();
    mainSummary = singlePointSummary(viol, '');
  } else if (spec.coreViol && spec.coreSummary) {
    // 分阶段：判异已在段内完成
    viol = spec.coreViol;
    mainSummary = spec.coreSummary;
  } else if (spec.shewhart) {
    const r = effType === 'p'
      ? evalLimitedRules(main.props.data, main.props.cl, pModel.pUcls, pModel.pLcls, spcRules, spcRuleK,
          // P 图限值被 [0,1] 钳位后不可反推 σ:直传逐批真实 σᵢ=√(p̄(1−p̄)/nᵢ)
          pModel.pNs.map((n) => Math.sqrt(main.props.cl * (1 - main.props.cl) / n)), detailOptions)
      : effType === 'c'
        ? evalLimitedRules(main.props.data, main.props.cl, main.props.ucl, main.props.lcl, spcRules, spcRuleK, Math.sqrt(main.props.cl), detailOptions)
      : evalRules(main.props.data, main.props.cl, (main.props.ucl - main.props.cl) / 3, spcRules, spcRuleK, detailOptions);
    viol = r.viol;
    mainSummary = r.pointRuleSummary!;
  } else {
    viol = spec.coreViol!;
    mainSummary = singlePointSummary(viol, effType === 'ewma' ? 'EWMA 超出时变控制限' : '累积和超出判定限 H');
  }

  // 离散图(R/S/MR)按其适用的准则 1–4 判异。反馈要求"先看极差图":极差失控会使
  // X̄ 控制限失去解释前提,故离散图须显示完整适用信号并计入结论。
  // 分阶段模式下用段内判异结果 staged.r(否则会因固定控制限而漏判/误判)。
  const dispViolByChart = new Map<string, Set<number>>();
  const variationSources: SpcChartViolations[] = [];
  if (spec.shewhart && !sigmaUnavailable) {
    for (const ch of spec.charts) {
      if (ch.main) continue;
      const chartLabel = effType === 'xbar-r' ? 'R' : effType === 'xbar-s' ? 'S' : effType === 'i-mr' ? 'MR' : ch.props.clLabel ?? '离散';
      if (staged && effType === 'xbar-r') {
        // 分阶段极差图:段内判异是唯一权威——0 失控也必须显式传空集,否则 ControlChart
        // 会回退到「点超全局固定限值」自算红点,图上标红与结论/明细/导出全矛盾(双审 P2)
        dispViolByChart.set(ch.t, staged.r.viol);
        if (staged.r.viol.size && staged.r.pointRuleSummary) {
          variationSources.push({ chartLabel, viol: staged.r.viol, summary: staged.r.pointRuleSummary, descPrefix: `${chartLabel} 图：` });
        }
      } else if (!spec.coreViol && ch.props.ucl != null) {
        const { ucl, lcl, data: cdata } = ch.props;
        const dr = evalLimitedRules(cdata as number[], ch.props.cl, ucl, lcl, spcRules, spcRuleK, undefined, detailOptions);
        dispViolByChart.set(ch.t, dr.viol); // 空集也传,同上:禁止图表回退自算
        if (dr.viol.size && dr.pointRuleSummary) {
          // MR 图数组索引 0 对应原始观测 2；结果列表统一映射回原观测索引。
          variationSources.push({
            chartLabel, viol: dr.viol, summary: dr.pointRuleSummary,
            indexOffset: effType === 'i-mr' ? 1 : 0, descPrefix: `${chartLabel} 图：`,
          });
        }
      }
    }
  }
  // 分阶段的 coreViol 虽已按自定义 K 判异，明细窗口同样由引擎按同一 K 逐点标记；
  // EWMA/CUSUM 均是单点明细。
  const violations = buildSpcViolationView(
    { chartLabel: MAIN_CHART_LABEL[effType], viol, summary: mainSummary },
    variationSources,
  );
  const variationChartLabel = effType === 'xbar-r' ? 'R' : effType === 'xbar-s' ? 'S' : effType === 'i-mr' ? 'MR' : null;

  // CORE-08:不可判定时 UCL/LCL/H/K 只是占位(塌缩到中心线/0),不得当作真实参数展示。
  const UNDETERMINED = '—（不可判定）';
  // fix2609l G22a(3b 尾巴):统计卡与报告层同一 reportNum 规则,小量级数据不再显示 0.0000 而报告为 4.70e-9
  const stats: { k: string; v: string }[] = [];
  if (effType === 'ewma') {
    stats.push(
      { k: '中心线 μ₀', v: reportNum(ewma.cl, 4) },
      { k: 'UCL（末端）', v: advancedUnavailable ? UNDETERMINED : reportNum(ewma.ucl[ewma.ucl.length - 1], 4) },
      { k: 'LCL（末端）', v: advancedUnavailable ? UNDETERMINED : reportNum(ewma.lcl[ewma.lcl.length - 1], 4) },
      { k: 'λ / L', v: `${ewma.lambda} / ${ewma.L}` },
      { k: '点数', v: String(advData.length) },
    );
  } else if (effType === 'cusum') {
    stats.push(
      { k: '判定限 H', v: advancedUnavailable ? UNDETERMINED : reportNum(cusum.H, 4) },
      { k: '允差 K', v: advancedUnavailable ? UNDETERMINED : reportNum(cusum.K, 4) },
      { k: 'k / h', v: `${CUSUM_K} / ${cusumHValue}` },
      { k: 'C⁺ 末值', v: reportNum(cusum.cp[cusum.cp.length - 1], 4) },
      { k: 'C⁻ 末值', v: reportNum(cusum.cn[cusum.cn.length - 1], 4) },
      { k: '点数', v: String(advData.length) },
    );
  } else {
    stats.push(
      { k: '中心线 ' + (main.props.clLabel ?? 'CL'), v: reportNum(main.props.cl, main.dec) },
      { k: 'UCL', v: shewhartUnavailable ? UNDETERMINED : reportNum(main.props.ucl, main.dec) },
      { k: 'LCL', v: shewhartUnavailable ? UNDETERMINED : reportNum(main.props.lcl, main.dec) },
    );
    if (effType === 'p') {
      stats.length = 0;
      stats.push(
        { k: '中心线 p̄', v: reportNum(pModel.pbar, 4) },
        { k: '样本量 nᵢ', v: pNLabel },
        { k: 'UCL 范围', v: pModel.pVariableN ? `${reportNum(pMinUcl, 4)}–${reportNum(pMaxUcl, 4)}` : reportNum(pModel.pUcl, 4) },
        { k: 'LCL 范围', v: pModel.pVariableN ? `${reportNum(pMinLcl, 4)}–${reportNum(pMaxLcl, 4)}` : reportNum(pModel.pLcl, 4) },
        { k: '样本数', v: String(pModel.pprop.length) },
      );
    } else if (effType === 'xbar-r' && staged) {
      stats.length = 0;
      staged.x.segments.forEach((sg) => {
        stats.push({ k: `「${sg.label}」CL·UCL·LCL`, v: `${reportNum(sg.cl, 3)} / ${reportNum(sg.ucl, 3)} / ${reportNum(sg.lcl, 3)}` });
      });
      stats.push({ k: '段数', v: String(staged.x.segments.length) }, { k: '子组数', v: String(M.k) });
    } else if (effType === 'xbar-r') {
      // 审查修复(720):pooled 时图上「R̄」标签=中心线 d₂σ̂ ≠ 数据极差均值,统计卡分列两值避免同屏同符号矛盾
      stats.push({ k: 'R̄ (数据均值)', v: reportNum(M.rbar, 3) });
      if (spcSigmaMethod === 'pooled') stats.push({ k: 'R 图 CL (d₂σ̂)', v: reportNum(M.rCl, 3) });
      stats.push({ k: spcSigmaMethod === 'pooled' ? 'σ̂ (合并标准差)' : 'σ̂ (R̄/d₂)', v: reportNum(M.sigmaChart, 4) }, { k: '子组数', v: String(M.k) });
    } else if (effType === 'xbar-s') {
      stats.push({ k: 'S̄ (数据均值)', v: reportNum(M.sbar, 4) });
      if (spcSigmaMethod === 'pooled') stats.push({ k: 'S 图 CL (c₄σ̂)', v: reportNum(M.sCl, 4) });
      stats.push({ k: spcSigmaMethod === 'pooled' ? 'σ̂ (合并标准差)' : 'σ̂ (S̄/c₄)', v: reportNum(M.sigmaChartS, 4) }, { k: '子组数', v: String(M.k) });
    }
    else if (effType === 'i-mr') stats.push({ k: 'MR̄', v: reportNum(M.mrbar, 3) }, { k: 'σ̂ (MR̄/d₂)', v: reportNum(M.iSig, 4) }, { k: '观测数', v: String(M.indiv.length) });
    else stats.push({ k: 'c̄', v: reportNum(cModel.cbar, 3) }, { k: '单位数', v: String(cModel.cdata.length) });
  }

  const baseReport = spcReport({
    // 有界前缀 + 引擎完整统计:顶部结论卡与右侧列表、导出同口径(含 R/S/MR 离散图失控点)
    violList: violations.items,
    violationSummary: {
      pointRuleHitCount: violations.pointRuleHitCount,
      affectedPointCount: violations.affectedPointCount,
      byRule: violations.byRule,
    },
    k: main.props.data.length,
    n: effType === 'p' ? pModel.pNs : effType === 'c' ? 1 : M.n,
    hasSubgroups: effType === 'p' || effType === 'c' ? false : M.hasSubgroups,
    structure: effType === 'p' ? 'attribute-p' : effType === 'c' ? 'attribute-c' : M.hasSubgroups ? 'subgroup' : 'individual',
    typeLabel: TYPE_TABS.find(([k]) => k === effType)?.[1] ?? effType,
    advancedChart: effType === 'ewma' || effType === 'cusum' ? effType : undefined,
    variationChartLabel,
    variationViolations: violations.variationItems,
    variationSummary: violations.variation,
    variableName: effType === 'p' || effType === 'c' ? undefined : variableName,
    dataRole: effType === 'p'
      ? `每批不良数 / 实际检验数；${pModel.pVariableN ? '逐批 nᵢ 生成变控制限' : `固定 n=${pModel.pN}`}`
      : effType === 'c' ? undefined : prepared.note,
  });

  const typeLabel = TYPE_TABS.find(([k]) => k === effType)?.[1] ?? effType;
  // CORE-08:σ̂ 不可判定时 X̄-R/I-MR 同样塌缩(同一 σ̂),不再建议「改用 X̄-R/I-MR」,只提示核查量具分辨率。
  const report = sigmaUnavailable
    ? {
        ...baseReport,
        verdict: 'warn' as const,
        headline: `${typeLabel} 不可判定——${sigmaUnavailable}。控制限塌缩为一条线，任何控制图都无法判异；请先核查量具分辨率（读数是否全部相同）或补测有效变异后再分析。`,
        checks: baseReport.checks.map((check) => check.name === '过程稳定性'
          ? { name: '过程稳定性', level: 'warn' as const, note: sigmaUnavailable }
          : check),
      }
    : baseReport;

  // 标签只随分析输入变化，让控制图在点选时复用已渲染的采样点。
  const labWord = { 'xbar-r': '子组', 'xbar-s': '子组', 'i-mr': '观测', ewma: '点', cusum: '点', p: '样本', c: '单位' }[effType];
  const mainLabels = effType === 'p' || effType === 'c' ? undefined : labelsFor(main.props.data.length);
  const ptLab = (i: number) => effType === 'p'
    ? `${labWord} ${i + 1}（n=${pModel.pNs[i]}）`
    : labWord + ' ' + (mainLabels?.[i] ?? (i + 1));
  const mrPtLab = (i: number) => ptLab(i + 1);

  return {
    M, textCols, labelsFor, ptLab, mrPtLab, stageCol, canStage, stageError, stageBlocked, advancedUnavailable, shewhartUnavailable, sigmaUnavailable,
    staged, advData, ewma, cusum, variableName,
    specs, effType, spec, main, viol, dispViolByChart, violations, variationChartLabel, stats, report,
  };
}

function SpcView({ T }: { T: ChartTokens }) {
  // GAP-10-23:按字段订阅(useShallow),toast/openMenu/varOpen 等纯 UI 字段不触发本页重渲染;
  // 文件末尾 React.memo 再挡住 App 父级重渲染的连带重算。
  const {
    spcType, setSpcType, spcRules, toggleRule, spcRuleK, setSpcRuleK,
    spcDataLayout, spcValueCol, spcSubgroupCol, setSpcRoles,
    spcStageCol, setSpcStageCol, selSub, setSelSub, showToast,
    spcSigmaMethod, setSpcSigmaMethod, spcShowZones, toggleSpcZones,
  } = useApp(useShallow((s) => ({
    spcType: s.spcType, setSpcType: s.setSpcType, spcRules: s.spcRules, toggleRule: s.toggleRule,
    spcRuleK: s.spcRuleK, setSpcRuleK: s.setSpcRuleK,
    spcDataLayout: s.spcDataLayout, spcValueCol: s.spcValueCol, spcSubgroupCol: s.spcSubgroupCol, setSpcRoles: s.setSpcRoles,
    spcStageCol: s.spcStageCol, setSpcStageCol: s.setSpcStageCol, selSub: s.selSub, setSelSub: s.setSelSub, showToast: s.showToast,
    spcSigmaMethod: s.spcSigmaMethod, setSpcSigmaMethod: s.setSpcSigmaMethod, spcShowZones: s.spcShowZones, toggleSpcZones: s.toggleSpcZones,
  })));
  const {
    model: rawModel, textCols: rawTextCols, pendingCells, pModel, cModel, mesRunning, transposeDataset,
  } = useData(useShallow((s) => ({
    model: s.model, textCols: s.textCols, pendingCells: s.pendingCells, pModel: s.pModel, cModel: s.cModel,
    mesRunning: s.mesRunning, transposeDataset: s.transposeDataset,
  })));
  // 第三轮 P2:O(N) 角色解析不得在每次交互(含 toast 出现/消失)重跑——与 App/Worksheet 同纪律
  const prepared = useMemo(
    () => prepareSpcData(rawModel, rawTextCols, {
      layout: spcDataLayout, valueColumn: spcValueCol, subgroupColumn: spcSubgroupCol,
      pendingCells,
    }),
    [rawModel, rawTextCols, pendingCells, spcDataLayout, spcValueCol, spcSubgroupCol],
  );
  const blocked = Boolean(prepared.error) && spcType !== 'p' && spcType !== 'c';
  const view = useMemo(
    () => blocked ? null : computeSpcPageView({
      prepared, rawModel, spcType, spcSigmaMethod, spcStageCol, spcRules, spcRuleK, spcShowZones, pModel, cModel,
    }),
    [blocked, prepared, rawModel, spcType, spcSigmaMethod, spcStageCol, spcRules, spcRuleK, spcShowZones, pModel, cModel],
  );
  const setRolesAndSyncSpec = (patch: Partial<{
    spcDataLayout: SpcDataLayout; spcValueCol: string | null; spcSubgroupCol: string | null;
  }>) => {
    setSpcRoles(patch);
    syncSpecForActiveMeasurement();
  };
  const rolePanel = (
    <SpcRolePanel
      model={rawModel} textCols={rawTextCols} prepared={prepared}
      layout={spcDataLayout} valueColumn={spcValueCol} subgroupColumn={spcSubgroupCol}
      onRoles={setRolesAndSyncSpec}
      onTranspose={() => {
        try {
          const derived = transposeDataset(prepared.subgroupLabels);
          setRolesAndSyncSpec({ spcDataLayout: 'rows', spcValueCol: null, spcSubgroupCol: 'text:原列子组' });
          const notes = datasetWriteNotes(derived.requested, derived.outcome).map((text) => ` · ${text}`).join('');
          showToast(`已转为行式子组工作表「${derived.name}」；原列名已保留为子组标签${notes}`);
        } catch (e) { showToast((e as Error).message); }
      }}
    />
  );
  if (!view) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {rolePanel}
        <Card style={{ padding: 24, borderColor: '#f0caca', color: '#a62b2b', lineHeight: 1.7 }}>
          <b>控制图未运行：</b>{prepared.error}<br />
          请在上方明确选择数据布局、测量值列和子组 ID。系统不会回退到“把所有数值列都当测量值”的旧口径。
        </Card>
      </div>
    );
  }
  const {
    M, textCols, ptLab, mrPtLab, stageCol, canStage, stageError, stageBlocked, sigmaUnavailable, advData, ewma, cusum, variableName,
    specs, effType, spec, main, viol, dispViolByChart, violations, variationChartLabel, stats, report,
  } = view;
  const uniqueViolCount = violations.affectedPointCount;
  const variationViolCount = violations.variation.affectedPointCount;

  const sel = selSub != null && selSub < main.props.data.length ? selSub : null;
  let subRows: { k: string; v: string }[] = [];
  if (sel != null) {
    if (effType === 'xbar-r' || effType === 'xbar-s') {
      const sg = M.subs[sel];
      subRows = sg.vals.map((v, j) => ({ k: '测量 ' + (j + 1), v: nf(v, 3) }));
      subRows.push({ k: '均值', v: nf(sg.mean, 3) }, { k: '极差', v: nf(sg.range, 3) }, { k: '标准差', v: nf(M.svals[sel], 4) });
    } else if (effType === 'i-mr') {
      subRows = [{ k: '观测值', v: nf(M.indiv[sel], 3) }];
      if (sel > 0) subRows.push({ k: '移动极差', v: nf(M.mr[sel] as number, 3) });
    } else if (effType === 'ewma') {
      subRows = [
        { k: '原始值', v: nf(advData[sel], 4) },
        { k: 'EWMA z', v: nf(ewma.z[sel], 4) },
        { k: 'UCL / LCL', v: nf(ewma.ucl[sel], 4) + ' / ' + nf(ewma.lcl[sel], 4) },
      ];
    } else if (effType === 'cusum') {
      subRows = [
        { k: '原始值', v: nf(advData[sel], 4) },
        { k: 'C⁺', v: nf(cusum.cp[sel], 4) },
        { k: 'C⁻', v: nf(cusum.cn[sel], 4) },
        { k: '判定限 H', v: nf(cusum.H, 4) },
      ];
    } else if (effType === 'p') {
      subRows = [
        { k: '不良数', v: String(pModel.pdef[sel]) },
        { k: '样本量', v: String(pModel.pNs[sel]) },
        { k: '不良率', v: nf(pModel.pprop[sel], 3) },
        { k: 'UCL / LCL', v: `${nf(pModel.pUcls[sel], 4)} / ${nf(pModel.pLcls[sel], 4)}` },
      ];
    } else {
      subRows = [{ k: '缺陷数', v: String(cModel.cdata[sel]) }];
    }
  }
  const selBad = sel != null && violations.isViolationPoint(sel);

  const ruleToggles = (['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8'] as const).map((k) => [k, `准则 ${k.slice(1)}`] as const);
  const ruleKKeys = Object.keys(DEFAULT_RULE_K) as Array<keyof NelsonRuleK>;
  const ruleKCustom = ruleKKeys.some((key) => spcRuleK[key] !== DEFAULT_RULE_K[key]);


  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {effType !== 'p' && effType !== 'c' && rolePanel}
      {stageBlocked ? (
        <Card style={{ padding: 20, borderColor: '#f0caca', color: '#a62b2b', lineHeight: 1.7 }}>
          <b>X̄-R 分阶段未运行，未生成统计结论：</b>{stageBlocked}。<br />
          阶段未启用时本页、质量总览、保存记录与导出报告一律不按全局控制限退化出结论，以免屏幕与归档件口径不一致。
          请修正阶段列（至少 2 个连续阶段、每段 ≥2 个子组），或
          <button
            type="button"
            onClick={() => setSpcStageCol(null)}
            style={{ ...stageSelStyle, marginLeft: 6, cursor: 'pointer', color: '#1f6fb2', borderColor: '#bcd6ee', fontWeight: 600 }}
          >
            改为不分阶段
          </button>
        </Card>
      ) : (
        <ReportCard data={report} />
      )}
      <Card style={{ padding: '11px 16px', display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 12, color: '#8a929d', fontWeight: 600 }}>控制图类型</span>
        <div style={{ display: 'flex', gap: 6 }}>
          {TYPE_TABS.map(([k, l]) => {
            const off = specs[k].disabled;
            return (
              <button
                type="button"
                key={k}
                title={off ? '单列数据无子组，不可用' : undefined}
                style={{ ...tabStyle(effType === k), ...(off ? { opacity: 0.45, cursor: 'not-allowed' } : {}) }}
                disabled={off}
                aria-pressed={effType === k}
                onClick={() => setSpcType(k)}
              >
                {l}
              </button>
            );
          })}
        </div>
        <span style={{ width: 1, height: 22, background: '#e5e9ee' }} />
        {spec.shewhart ? (
          <>
            <span style={{ fontSize: 12, color: '#8a929d', fontWeight: 600 }}>判异准则</span>
            <div style={{ display: 'flex', gap: 7, flexWrap: 'wrap', alignItems: 'center' }}>
              {ruleToggles.map(([k, l]) => {
                const no = Number(k.slice(1)) as RuleNo;
                const d = RULE_DEFS[no];
                const unavailable = (effType === 'p' || effType === 'c') && no > 4;
                const kKey = `k${no}` as keyof NelsonRuleK;
                return (
                  <span key={k} style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                    <button
                      type="button"
                      style={{ ...chipStyle(!unavailable && spcRules[k]), fontFamily: 'inherit', ...(unavailable ? { opacity: 0.4, cursor: 'not-allowed' } : {}) }}
                      disabled={unavailable}
                      aria-pressed={!unavailable && spcRules[k]}
                      onClick={() => toggleRule(k)}
                      title={unavailable ? 'P/C 属性控制图仅适用准则 1–4' : `${d.def}(${d.points})· ${d.source}`}
                    >
                      <span style={{ width: 7, height: 7, borderRadius: '50%', background: !unavailable && spcRules[k] ? '#1f6fb2' : '#c8cfd8' }} />
                      {l}
                    </button>
                    {!unavailable && spcRules[k] && (
                      <RuleKInput
                        key={String(spcRuleK[kKey])}
                        ruleKey={kKey}
                        value={spcRuleK[kKey]}
                        onCommit={setSpcRuleK}
                        title={`准则 ${no} 参数 K${no}(标准值 ${DEFAULT_RULE_K[kKey]},失焦/回车生效)`}
                      />
                    )}
                  </span>
                );
              })}
              <button
                type="button"
                onClick={() => setSpcRuleK({ ...DEFAULT_RULE_K })}
                style={{ ...stageSelStyle, fontSize: 11.5, cursor: 'pointer', color: '#1f6fb2', borderColor: '#bcd6ee', fontWeight: 600 }}
                title="将全部判异准则 K 值重置为 Nelson/Minitab 标准值"
              >
                恢复标准值
              </button>
            </div>
          </>
        ) : (
          <span style={{ fontSize: 12, color: '#9aa2ad' }}>判异：超出控制限（Nelson 准则不适用）</span>
        )}
        {spec.shewhart && (effType === 'xbar-r' || effType === 'xbar-s') && (
          <>
            <span style={{ width: 1, height: 22, background: '#e5e9ee' }} />
            <span style={{ fontSize: 12, color: '#8a929d', fontWeight: 600 }}>σ 估计</span>
            <select
              style={stageSelStyle}
              value={spcSigmaMethod}
              onChange={(e) => setSpcSigmaMethod(e.target.value === 'classic' ? 'classic' : 'pooled')}
              title="控制限 σ̂ 估计方法：Minitab 标准 X̄-R/X̄-S 图默认使用 R̄/d2 或 S̄/c4；合并标准差 Sp/c4(d+1) 为显式可选口径"
            >
              <option value="classic">{effType === 'xbar-s' ? 'S̄/c₄（Minitab 默认）' : 'R̄/d₂（Minitab 默认）'}</option>
              <option value="pooled">合并标准差（可选）</option>
            </select>
          </>
        )}
        {spec.shewhart && (
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: '#5b6472', cursor: 'pointer' }}
            title="±1SL/±2SL σ 区带线与数值标注（SL=sigma level，与规格限 USL/LSL 无关）">
            <input type="checkbox" checked={spcShowZones} onChange={toggleSpcZones} />
            σ 区带（±1/±2SL）
          </label>
        )}
        {canStage && effType === 'xbar-r' && (
          <>
            <span style={{ width: 1, height: 22, background: '#e5e9ee' }} />
            <span style={{ fontSize: 12, color: '#8a929d', fontWeight: 600 }}>分阶段</span>
            <select
              style={stageSelStyle}
              value={spcStageCol != null && stageCol < 0 ? -2 : stageCol}
              onChange={(e) => {
                const next = +e.target.value;
                setSpcStageCol(next >= 0 ? textCols[next]?.name ?? null : null);
              }}
            >
              <option value={-1}>不分阶段</option>
              {/* 已选阶段列不存在时保留一个占位选项，否则下拉框停在「不分阶段」而无法触发清除 */}
              {spcStageCol != null && stageCol < 0 && <option value={-2} disabled>按 {spcStageCol}（列不存在）</option>}
              {textCols.map((c, i) => <option key={c.name} value={i}>按 {c.name}</option>)}
            </select>
            {stageError && (
              <span role="alert" style={{ fontSize: 11.5, color: '#b65400' }}>阶段未启用：{stageError}</span>
            )}
          </>
        )}
        {mesRunning && (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: '#1f6fb2', fontWeight: 600 }}>
            <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#1f6fb2', animation: 'qmPulse 1s infinite' }} />
            MES 采集中
          </span>
        )}
        <span className="mono" style={{ marginLeft: 'auto', fontSize: 11.5, color: '#8a929d' }}>{spec.sub}</span>
      </Card>

      {spec.shewhart && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 22px', padding: '7px 16px', background: '#fbfcfd', border: '1px solid #e6e9ee', borderRadius: 5, fontSize: 11.5, color: '#7a828d', lineHeight: 1.6 }}>
          <span style={{ fontWeight: 700, color: '#98a1ac' }}>判异准则说明</span>
          {ruleKCustom && (
            <span
              role="alert"
              style={{ fontWeight: 700, color: '#8a5a00', background: '#fdf3df', border: '1px solid #ecd9ae', borderRadius: 4, padding: '1px 9px' }}
            >
              ⚠ 自定义判异参数（非 Nelson/Minitab 标准值）
            </span>
          )}
          {([1, 2, 3, 4, 5, 6, 7, 8] as const).map((n) => {
            const kKey = `k${n}` as keyof NelsonRuleK;
            return (
              <span key={n}>
                <b style={{ color: '#5b6472' }}>{RULE_DEFS[n].name}</b>:{ruleKDesc(n, spcRuleK)}
                {spcRuleK[kKey] === DEFAULT_RULE_K[kKey]
                  ? <>（{RULE_DEFS[n].points}）</>
                  : <b style={{ color: '#8a5a00' }}> [自定义 K，标准值 {DEFAULT_RULE_K[kKey]}]</b>}
              </span>
            );
          })}
          <span style={{ color: '#a3abb5' }}>
            依据：Nelson (1984) / Minitab 特殊原因检验；R、S、MR、P、C 图仅适用准则 1–4，X̄/I 图适用 1–8
          </span>
        </div>
      )}

      {!stageBlocked && !sigmaUnavailable && variationChartLabel && (
        <div style={{
          padding: '10px 16px', borderRadius: 5, border: `1px solid ${variationViolCount ? '#efc7c7' : '#cfe5d3'}`,
          background: variationViolCount ? '#fff6f6' : '#f5fbf6', color: variationViolCount ? '#a62b2b' : '#2c6b3c',
          fontSize: 12.5, lineHeight: 1.6,
        }}>
          <b>判读顺序：先看 {variationChartLabel} 图。</b>{' '}
          {variationViolCount > 0
            ? `${variationChartLabel} 图检出 ${variationViolCount} 个异常点，过程变异尚未受控；此时均值/单值图的控制限缺乏稳定变异前提，暂不解释其信号，先调查离散异常。`
            : `${variationChartLabel} 图未检出异常，过程变异受控；现在才可继续解释 ${effType === 'i-mr' ? 'I' : 'X̄'} 图。`}
        </div>
      )}

      {!stageBlocked && <div className="responsive-grid-2" style={{ display: 'grid', gridTemplateColumns: '1fr 300px', gap: 16 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {(() => {
            if (sigmaUnavailable) {
              // CORE-08:σ̂=0/亚分辨率时控制限塌缩到中心线,图形无判读意义,与专项报告一致不出图。
              return (
                <Card style={{ padding: 20, borderColor: '#efd9b4', color: '#8a4f08', lineHeight: 1.7 }}>
                  <b>{TYPE_TABS.find(([k]) => k === effType)?.[1] ?? effType} 控制图不可判定：</b>{sigmaUnavailable}。<br />
                  零变异数据的控制限塌缩为一条线，任何舍入误差都会被误判为超限；X̄-R/X̄-S/I-MR/EWMA/CUSUM 共用同一 σ̂，换图型同样无法判异。请先核查量具分辨率（读数是否全部相同）或补测有效变异后再分析。
                </Card>
              );
            }
            const renderChart = (ch: (typeof spec.charts)[number], hideXAxis: boolean) => {
              const chartSelection = ch.main ? sel : effType === 'i-mr' ? (sel != null && sel > 0 ? sel - 1 : null) : sel;
              const selectChartPoint = (index: number) => setSelSub(effType === 'i-mr' && !ch.main ? index + 1 : index);
              return (
                <ControlChart
                  T={T}
                  {...ch.props}
                  dec={ch.dec}
                  hideXAxis={hideXAxis}
                  violations={ch.main ? viol : dispViolByChart.get(ch.t)}
                  sel={chartSelection}
                  onPoint={selectChartPoint}
                  ptLabel={effType === 'i-mr' && !ch.main ? mrPtLab : ptLab}
                />
              );
            };
            // 批次716-R3(人工反馈716 PPT 第4页):X̄ 与 R/S 合并为上下双面板单标题,
            // 共享横轴(两面板点数相同,X 定位一致;上面板隐藏 X 轴刻度)。
            // I-MR 的 MR 序列比 I 少一点,横轴无法逐点对齐,保持独立卡片。
            const combined = (effType === 'xbar-r' || effType === 'xbar-s') && spec.charts.length === 2;
            if (combined) {
              const [top, bottom] = spec.charts;
              const comboLabel = effType === 'xbar-r' ? 'Xbar-R' : 'Xbar-S';
              const stagedNote = top.t.includes('分阶段') ? ' · 分阶段' : '';
              return (
                <Card>
                  <div style={{ display: 'flex', alignItems: 'center', padding: '11px 16px', borderBottom: '1px solid #edf0f3' }}>
                    <div style={{ fontWeight: 600, color: '#33404f' }}>{`${variableName} 的 ${comboLabel} 控制图${stagedNote}`}</div>
                    <div style={{ marginLeft: 'auto', fontSize: 11, color: '#a3abb5' }}>上:均值 X̄ / 下:{effType === 'xbar-r' ? '极差 R' : '标准差 S'} · 点击数据点查看明细</div>
                  </div>
                  <div style={{ padding: '8px 14px 4px' }}>
                    {renderChart(top, true)}
                    {renderChart(bottom, false)}
                  </div>
                </Card>
              );
            }
            return spec.charts.map((ch) => (
              <Card key={ch.t}>
                <div style={{ display: 'flex', alignItems: 'center', padding: '11px 16px', borderBottom: '1px solid #edf0f3' }}>
                  <div style={{ fontWeight: 600, color: '#33404f' }}>{ch.t}</div>
                  <div style={{ marginLeft: 'auto', fontSize: 11, color: '#a3abb5' }}>点击数据点查看明细</div>
                </div>
                <div style={{ padding: '8px 14px 4px' }}>
                  {renderChart(ch, false)}
                </div>
              </Card>
            ));
          })()}
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {sel != null && (
            <div style={{ background: '#fff', border: '1px solid #cfe0f0', borderRadius: 5, padding: '14px 16px', boxShadow: '0 1px 2px rgba(20,30,50,0.04)' }}>
              <div style={{ display: 'flex', alignItems: 'center', marginBottom: 8 }}>
                <div style={{ fontWeight: 600, color: '#1f6fb2' }}>{ptLab(sel)}</div>
                <div style={{ marginLeft: 'auto', fontSize: 11, fontWeight: 700, padding: '2px 9px', borderRadius: 10, background: selBad ? '#fdecec' : '#e8f4ea', color: selBad ? '#c22f2f' : '#2c8a45' }}>
                  {selBad ? '失控点' : '受控'}
                </div>
              </div>
              <KvRows rows={subRows} />
              {(effType === 'xbar-r' || effType === 'xbar-s' || effType === 'i-mr') && (
                <button
                  type="button"
                  onClick={() => useApp.getState().goTo('worksheet')}
                  style={{ width: '100%', marginTop: 10, padding: '6px 0', textAlign: 'center', border: '1px solid #bcd6ee', background: '#fff', color: '#1f6fb2', borderRadius: 5, fontSize: 12, fontWeight: 600, fontFamily: 'inherit', cursor: 'pointer' }}
                >
                  在工作表中查看此行 →
                </button>
              )}
            </div>
          )}
          <Card style={{ padding: '15px 16px' }}>
            <div style={{ fontWeight: 600, color: '#33404f', marginBottom: 10 }}>控制限与参数</div>
            <KvRows rows={stats} />
          </Card>
          <div style={{ background: '#fff', border: '1px solid #f0d3d3', borderRadius: 5, padding: '15px 16px', boxShadow: '0 1px 2px rgba(20,30,50,0.04)' }}>
            <div style={{ fontWeight: 600, color: '#c22f2f', marginBottom: 6, display: 'flex', alignItems: 'center' }}>
              检验结果（按实际点去重）
              {sigmaUnavailable ? (
                <span style={{ marginLeft: 8, background: '#eef0f3', color: '#5b6472', fontSize: 11, padding: '1px 7px', borderRadius: 9 }}>不可判定</span>
              ) : (
                <span className="mono" style={{ marginLeft: 8, background: '#e23b3b', color: '#fff', fontSize: 11, padding: '1px 7px', borderRadius: 9 }}>{uniqueViolCount} 点</span>
              )}
            </div>
            {sigmaUnavailable ? (
              <div style={{ padding: '8px 0', fontSize: 12.5, color: '#b65400', fontWeight: 500 }}>不可判定：{sigmaUnavailable}</div>
            ) : uniqueViolCount === 0 && (
              <div style={{ padding: '8px 0', fontSize: 12.5, color: '#2c8a45', fontWeight: 500 }}>✓ 未检出失控点，过程受控</div>
            )}
            {violations.items.map((o) => (
              <div key={(o.chartLabel || 'main') + '-' + o.rule + '-' + o.i} style={{ padding: '8px 0', borderTop: '1px solid #f6eaea', fontSize: 12.5 }}>
                <div style={{ color: '#c22f2f', fontWeight: 600 }}>{o.chartLabel ? `${o.chartLabel} 图 · ` : ''}{ptLab(o.i)}{spec.shewhart ? ` · 准则 ${o.rule}` : ''}</div>
                <div style={{ color: '#8a929d', marginTop: 2 }}>{o.desc}</div>
              </div>
            ))}
            {violations.pointRuleHitCount > 0 && (
              <div style={{ padding: '8px 0', fontSize: 12, color: '#9aa2ad', borderTop: '1px solid #f6eaea' }}>
                {violations.pointRuleHitCount > SPC_PAGE_DETAIL_ROWS ? '… ' : ''}共 {uniqueViolCount} 个失控点 · {violations.pointRuleHitCount} 个点-准则命中
              </div>
            )}
          </div>
        </div>
      </div>}
    </div>
  );
}

/** 主题 tokens 按值比较:App 每次渲染新建 T 对象,不应因此让 SPC 页整页重算(GAP-10-23)。 */
export const Spc = memo(SpcView, (previous, next) => sameChartTokens(previous.T, next.T));
