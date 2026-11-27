import assert from "node:assert/strict";
import test from "node:test";
import { createTouchRemoteReader, touchscreenUsage } from "../touch-remote.js";

const tip = 0x000d0042;
const x = 0x00010030;
const y = 0x00010031;

function field(reportSize, usages, logicalMinimum = 0, logicalMaximum = 1) {
  return { reportSize, reportCount: usages.length, isAbsolute: true, usages, logicalMinimum, logicalMaximum };
}

function eventReader(reader, reportId) {
  let timeStamp = 0;
  return (bytes, options = {}) => {
    timeStamp += options.elapsed ?? 30;
    return reader.read({ reportId, data: new DataView(Uint8Array.from(bytes).buffer), timeStamp }, options.enabled);
  };
}

const lp998 = {
  ...touchscreenUsage,
  inputReports: [{
    reportId: 6,
    items: [
      field(1, [tip, 0x000d0032, 0x000d0047]),
      field(5, [0x000d0051], 0, 5),
      field(12, [x], 0, 1000),
      field(12, [y], 0, 1000)
    ]
  }]
};

test("实机报告在抬起时识别滑动和轻点，忽略预备报告和重复抬起", () => {
  const read = eventReader(createTouchRemoteReader([lp998]), 6);
  assert.equal(read([0x02, 0xf4, 0xe1, 0x15]), undefined);
  assert.equal(read([0x03, 0xf4, 0xe1, 0x15]), undefined);
  assert.equal(read([0x03, 0xf4, 0x01, 0x4b]), undefined);
  assert.equal(read([0x02, 0xf4, 0x11, 0x3d]), "swipeDown");
  assert.equal(read([0x02, 0xf4, 0x11, 0x3d]), undefined);
  assert.equal(read([0x03, 0xf4, 0xc1, 0x26]), undefined);
  assert.equal(read([0x03, 0xf4, 0x01, 0x00]), undefined);
  assert.equal(read([0x02, 0xf4, 0x61, 0x1d]), "swipeUp");
  assert.equal(read([0x03, 0xf4, 0x01, 0x19]), undefined);
  assert.equal(read([0x02, 0xf4, 0x01, 0x19]), "tap");
  assert.equal(read([0x03, 0xbc, 0x92, 0x12]), undefined);
  assert.equal(read([0x03, 0xc8, 0x90, 0x12]), undefined);
  assert.equal(read([0x02, 0x64, 0x40, 0x12]), "swipeLeft");
});

const otherRemote = {
  ...touchscreenUsage,
  inputReports: [{
    reportId: 0,
    items: [
      field(8, [y, x], -100, 100),
      { ...field(4, [0]), isConstant: true },
      field(3, [tip]),
      field(1, [0x000d0032])
    ]
  }]
};

test("按描述符解析不同的报告编号、字段顺序、位宽和有符号坐标", () => {
  const read = eventReader(createTouchRemoteReader([otherRemote]), 0);
  assert.equal(read([30, 0, 0x10]), undefined);
  assert.equal(read([226, 0, 0x10]), undefined);
  assert.equal(read([0, 0, 0]), "swipeUp");
  assert.equal(read([30, 22, 0x10]), undefined);
  assert.equal(read([0, 0, 0]), "tap");
});

test("中断和不完整报告不会触发播放或调速，长按松开仍可识别", () => {
  const reader = createTouchRemoteReader([otherRemote]);
  const read = eventReader(reader, 0);
  read([30, 0, 0x10]);
  reader.cancel();
  assert.equal(read([0, 0, 0]), undefined);
  read([30, 0, 0x10], { enabled: false });
  assert.equal(read([0, 0, 0]), undefined);
  read([30, 0, 0x10]);
  assert.equal(read([0, 0, 0], { elapsed: 3000 }), "tap");
  assert.equal(read([0, 0x10]), undefined);
  assert.equal(read([0, 0, 0]), undefined);
});

test("拒绝无法唯一识别的触摸布局和非触摸屏设备", () => {
  assert.equal(createTouchRemoteReader([{ ...otherRemote, usage: 5 }]), null);
  assert.equal(createTouchRemoteReader([otherRemote, { ...otherRemote, usagePage: 1 }]), null);
  assert.equal(createTouchRemoteReader([{
    ...touchscreenUsage,
    inputReports: [{ reportId: 1, items: [field(1, [tip]), field(8, [x, y, x], 0, 100)] }]
  }]), null);
});
