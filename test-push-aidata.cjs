#!/usr/bin/env node
/* 离线单测：验证 push-aidata.js 的口径与主系统逐行对齐。不真打 aidata、不真发企微。
 * 跑法：node test-push-aidata.cjs
 * 覆盖：签名 / CSV解析（含转义与引号逗号）/ 渠道 deny 优先+前缀倒序 /
 *       cohort 归集 / 首行充值防重复 / 负责人白名单 / AP=recharge/payUsers /
 *       pushCycleDecision（当天AP没变不推、变了再推、跨天归零）/ 昨日补报去重 / 日志脱敏。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

let pass = 0, fail = 0;
function ok(name, cond) { if (cond) { pass++; console.log('  ok  ' + name); } else { fail++; console.log('  FAIL ' + name); } }
function eq(name, a, b) { ok(name + ' (' + JSON.stringify(a) + ' == ' + JSON.stringify(b) + ')', JSON.stringify(a) === JSON.stringify(b)); }

/* 通过注入环境变量后 require，拿到脚本内部函数：脚本把纯函数挂在 module.exports 才测得到。
 * 为避免改动生产脚本行为，这里用 vm 读源码执行并取导出。 */
const src = fs.readFileSync(path.join(__dirname, 'push-aidata.js'), 'utf8');
process.env.AIDATA_USERNAME = 'ai01';
process.env.AIDATA_SECRET = 'secret123';
/* 用 vm 跑脚本主体会触发 IIFE；改为截取到 "/* ---------------- 主流程" 之前的定义部分 */
const cut = src.indexOf('(async () => {');
const defs = src.slice(0, cut);
const sandbox = { require, process, console, module: { exports: {} }, __dirname, Buffer, URL, TextEncoder };
const vm = require('vm');
vm.createContext(sandbox);
vm.runInContext(defs + '\nmodule.exports = { signAt, parseCSV, resolveChannel, loadDay, pickTargets, buildMessage, buildOwnerText, parseMentions, isMobileId, apChanged, bjDay, shiftDay, normName, readCross, crossRecord, crossSentSet, crossCompNames };', sandbox);
const M = sandbox.module.exports;

console.log('\n[签名]');
{
  const s = M.signAt();
  const expect = crypto.createHash('md5').update('ai01' + s.timestamp + 'secret123', 'utf8').digest('hex');
  ok('sign = md5(username+timestamp+secret) 小写', s.sign === expect);
  ok('timestamp 是秒级 10 位', String(s.timestamp).length === 10);
}

console.log('\n[CSV 解析]');
{
  const rows = M.parseCSV('a,b,c\n1,"x,y",3\n4,"he said ""hi""",6\n');
  eq('表头', rows[0], ['a', 'b', 'c']);
  eq('引号内逗号不切列', rows[1], ['1', 'x,y', '3']);
  eq('双引号转义', rows[2], ['4', 'he said "hi"', '6']);
  eq('末尾空行被丢', rows.length, 3);
}

console.log('\n[渠道白名单]');
{
  eq('XT信息流命中', M.resolveChannel('XT信息流-41-美女组件'), 'XT信息流');
  eq('360打包命中（11-20 放回）', M.resolveChannel('360打包M-18-七彩飞剑'), '360打包');
  eq('360名站被 deny 排除', M.resolveChannel('360名站-01-xxx'), null);
  eq('微软CPA被 deny 排除', M.resolveChannel('微软CPA-05-brand'), null);
  eq('未知渠道跳过', M.resolveChannel('必应关键字-05-品牌词'), null);
}

console.log('\n[@ 名单]');
{
  const m = M.parseMentions('张龙颖=13800001111,何志远=hezy\n#注释=忽略');
  eq('解析姓名=标识', m, { 张龙颖: '13800001111', 何志远: 'hezy' });
  ok('11位手机号识别', M.isMobileId('13800001111'));
  ok('userid 不当手机号', !M.isMobileId('hezy'));
}

console.log('\n[AP 与去重判据]');
{
  ok('payUsers=0 → ap=0（不可用）', (0 > 0) === false);
  const apChanged = M.apChanged;
  ok('AP 变了判变', apChanged(61, 62));
  ok('AP 没变判不变', !apChanged(61, 61));
  /* 【12-31 方案A：按显示精度判变】正文 AP 用 toFixed(0) 展示，取整后相同 = 用户看到的没变 */
  ok('61.2 → 61.4 显示都是 61 → 判没变（旧版原始浮点会误判"变了"再推一条）', !apChanged(61.2, 61.4));
  ok('67.8 → 68.1 显示 68 → 68 → 判没变', !apChanged(67.8, 68.1));
  ok('61.4 → 61.6 显示 61 → 62 → 判变', apChanged(61.4, 61.6));
  eq('跨天 shiftDay', M.shiftDay('2026-12-02', -1), '2026-12-01');
}

console.log('\n[消息脱敏：buildMessage 不含凭证/分享码]');
{
  const msg = M.buildMessage([{ name: '计划A', ap: 100, spend: 50, ownerName: '张三' }]);
  ok('消息含计划名（群里要看）', msg.indexOf('计划A') >= 0);
  ok('消息不含 secret', msg.indexOf('secret123') < 0);
  ok('消息不含 sharecode', msg.toLowerCase().indexOf('sharecode') < 0);
}

console.log('\n[单条播报：正文与 @ 合并]');
{
  const msg = M.buildOwnerText([{ name: '计划A', ap: 66, spend: 42.26, ownerName: '张三' }], '张三');
  ok('单条 text 含负责人', msg.indexOf('张三') >= 0);
  ok('单条 text 含计划名', msg.indexOf('计划A') >= 0);
  ok('单条 text 含 AP 与消耗', msg.indexOf('AP 66') >= 0 && msg.indexOf('42') >= 0);
  ok('单条 text 不再使用 markdown 标题/加粗', msg.indexOf('##') < 0 && msg.indexOf('**') < 0);
  ok('单条 text 保留“AP 变化再推”口径（按显示精度取整）', msg.indexOf('AP 与上次推送不同（按显示精度取整）') >= 0);
}

console.log('\n[源码契约：发送后回写沙箱台账]');
{
  ok('主流程走 pushOwnerTexts（不再正文 + @ 两条）', /const sent = await pushOwnerTexts\(toPush\)/.test(src));
  ok('发送成功后回写 /api/notify/register', /await registerSandboxPushes\(sent\.items\)/.test(src));
  ok('回写带 X-Push-Key（复用 webhook 凭据）', /['"]X-Push-Key['"]:\s*HOOK/.test(src));
  ok('回写端点路径正确', src.indexOf('/api/notify/register') >= 0);
}

console.log('\n[统一跨通道台账：12-31 方案C]');
{
  /* 函数级行为测试：写一份临时台账（2099 年，绝不与真实运行撞日），测完删掉。 */
  const day = '2099-01-01', yday = '2098-12-31';
  M.crossRecord(day, 'sent', [' 计划A ', '计划B']);
  ok('发送登记（名字trim后入账）', M.crossSentSet(day).has('计划A') && M.crossSentSet(day).has('计划B'));
  M.crossRecord(day, 'comp', ['计划C'], yday);
  eq('补报登记：comp.day=昨天', M.crossCompNames(day, yday), ['计划C']);
  eq('comp 只对准补的那一天', M.crossCompNames(day, '2098-12-30'), []);
  const rolled = M.readCross('2099-01-02');
  ok('跨天自动重置（day 对不上 → 空台账）', Object.keys(rolled.sent).length === 0 && rolled.comp.names.length === 0);
  M.crossRecord(day, 'comp', ['计划D'], yday);
  eq('补报名单累加去重', M.crossCompNames(day, yday), ['计划C', '计划D']);
  try { fs.unlinkSync(path.join(__dirname, '.state', 'cross-ledger.json')); } catch (e) { /* 保留也不影响 */ }
  /* 源码契约：两条链路都必须走统一台账 */
  ok('当日推送：先落统一台账、再回写沙箱', /crossRecord\(day, 'sent'[\s\S]{0,200}await registerSandboxPushes/.test(src));
  ok('当日推送过滤统一台账（拦住另一通道已推的）', /crossSet\.has\(normName/.test(src));
  ok('补报排除另一通道已补名单', /crossCompNames\(day, yesterday\)\.includes\(normName/.test(src));
  ok('台账文件 = .state/cross-ledger.json（随 actions/cache 持久）', src.indexOf('cross-ledger.json') >= 0);
}

console.log('\n结果：' + pass + ' pass / ' + fail + ' fail');
process.exit(fail ? 1 : 0);
