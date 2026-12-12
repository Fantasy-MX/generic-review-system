/**
 * 与数据库 CHECK 约束同源的取值集合（键）与其中文称谓（值）。
 *
 * 放在 lib 而不是 services：配置校验层（lib/review-config.mjs）要用它判"这个值合不合法"，
 * 域字典（services/states.mjs）要用它下发中文标签，而架构纪律要求 lib 不依赖业务层。
 * 一处定义、两边引用——加一个阶段类型只需要改这一份，配置校验与界面文案同时跟上。
 */
export const MATERIAL_KIND = {
  application: '主材料',
  annex: '附件材料',
  other: '其他材料',
};

export const STAGE_KIND = {
  qualification: '资格审核',
  review: '专家评审',
  vote: '委员会投票',
  confirmation: '结果确认',
  other: '其他阶段',
};

export const RESPONSE_MODE = {
  total_only: '整体打分',
  indicator: '分指标打分',
  qualitative: '定性评价',
};
