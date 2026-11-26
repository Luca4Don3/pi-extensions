/**
 * pi-token-speed 渲染回归测试
 *
 * 覆盖 ResettableSettingsList 的提示行改写与弹窗透传：
 * 子菜单/弹窗打开时 super.render() 直接返回弹窗行，末行是弹窗边框，
 * 不能被列表提示行覆盖。此前缺少该守卫，provider overrides 列表为空
 * 时打开「添加」对话框会把底边框替换成提示文字。
 *
 * 纯渲染逻辑，不启动 TUI、不发起任何网络请求。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const module_ = await jiti.import(
  fileURLToPath(new URL("../src/ui/resettable-settings-list.ts", import.meta.url)),
);
const { ResettableSettingsList } = module_;

/** 真实终端宽度，避免提示行被 truncateToWidth 截断后匹配不到尾部。 */
const WIDTH = 120;
/** 伪造的弹窗底边框，用于断言末行未被改写。 */
const BORDER = "─────────────";
/** 弹窗渲染出的行（工厂造，避免多个用例共享同一个可变数组）；末行为边框。 */
const dialogLines = () => [" title ", " body ", BORDER];

const theme = {
  label: (text) => text,
  value: (text) => text,
  description: (text) => text,
  cursor: ">",
  hint: (text) => text,
};

const tui = { requestRender() {} };
const noop = () => {};

/** 构造一个列表；actions 为空时等价于普通 SettingsList。 */
function makeList(items, actions) {
  return new ResettableSettingsList(
    items,
    WIDTH,
    theme,
    noop,
    noop,
    noop,
    tui,
    actions,
  );
}

const item = (id) => ({ id, label: id, currentValue: "value" });
const lastLine = (list) => list.render(WIDTH).at(-1);

test("1. 弹窗打开时原样透传弹窗输出（空列表）", () => {
  const list = makeList([], { onAdd: noop });
  list.showModal({ render: dialogLines });

  assert.deepEqual(
    list.render(WIDTH),
    dialogLines(),
    "弹窗输出被列表提示行改写（空列表分支会覆盖末行）",
  );
});

test("2. 弹窗打开时原样透传弹窗输出（非空列表）", () => {
  // 非空列表在修复前也不会命中改写分支（边框不含 "Esc to cancel"），
  // 此用例防未来分支扩展时重新引入同类问题。
  const list = makeList([item("a")], { onAdd: noop });
  list.showModal({ render: dialogLines });

  assert.deepEqual(list.render(WIDTH), dialogLines(), "弹窗输出被列表内容污染");
});

test("3. 弹窗打开时不改写弹窗自身的渲染输出", () => {
  const dialog = { render: dialogLines };
  const list = makeList([], { onAdd: noop });
  list.showModal(dialog);
  list.render(WIDTH);

  assert.equal(dialog.render(WIDTH).at(-1), BORDER, "弹窗渲染缓存被改写");
});

test("4. 空列表无弹窗时提示添加快捷键", () => {
  const list = makeList([], { onAdd: noop });

  assert.match(lastLine(list), /Press \(a\) to add a provider override/, "缺少添加提示");
});

test("5. 非空列表无弹窗时提示全部快捷键", () => {
  const list = makeList([item("a")], { onAdd: noop, onDelete: noop });
  const line = lastLine(list);

  for (const hint of ["Enter/Space to change", "a add", "d remove", "r reset to default", "Esc to cancel"]) {
    assert.ok(line.includes(hint), `提示行缺少「${hint}」：${line}`);
  }
});

test("6. 关闭弹窗后恢复列表提示", () => {
  const list = makeList([], { onAdd: noop });
  list.showModal({ render: dialogLines });
  list.closeModal();

  assert.match(lastLine(list), /Press \(a\) to add a provider override/, "关闭弹窗后提示未恢复");
});
