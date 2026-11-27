export const touchscreenUsage = { usagePage: 0x0d, usage: 0x04 };

const tipUsage = 0x000d0042;
const xUsage = 0x00010030;
const yUsage = 0x00010031;
const contactCountUsage = 0x000d0054;

function describeReport({ items }) {
  const fields = new Map();
  let offset = 0;
  for (const item of items) {
    const { reportSize: size, reportCount: count, logicalMinimum: minimum, logicalMaximum: maximum } = item;
    if (!item.isConstant && !item.isArray && item.isAbsolute && size > 0 && size <= 32) {
      for (let index = 0; index < count; index++) {
        const usage = item.isRange
          ? Math.min(item.usageMinimum + index, item.usageMaximum)
          : item.usages?.[Math.min(index, item.usages.length - 1)];
        if (![tipUsage, xUsage, yUsage, contactCountUsage].includes(usage)) continue;
        if (fields.has(usage)) return;
        fields.set(usage, { offset: offset + index * size, size, minimum, maximum });
      }
    }
    // 填充和无关字段也占用报告中的位。
    offset += size * count;
  }
  const tip = fields.get(tipUsage);
  const x = fields.get(xUsage);
  const y = fields.get(yUsage);
  if (!tip || tip.minimum !== 0 || tip.maximum !== 1 || !x || x.maximum <= x.minimum || !y || y.maximum <= y.minimum) return;
  return { bytes: Math.ceil(offset / 8), tip, x, y, count: fields.get(contactCountUsage) };
}

function readField(data, { offset, size, minimum }) {
  let value = 0;
  for (let index = 0; index < size; index++) {
    const bit = offset + index;
    const byte = data.getUint8(Math.floor(bit / 8));
    value += ((byte >> (bit % 8)) & 1) * 2 ** index;
  }
  return minimum < 0 && value >= 2 ** (size - 1) ? value - 2 ** size : value;
}

export function createTouchRemoteReader(collections) {
  const reports = new Map();
  const reportCounts = new Map();
  for (const collection of collections) {
    for (const report of collection.inputReports) {
      const id = report.reportId;
      reportCounts.set(id, (reportCounts.get(id) ?? 0) + 1);
      if (collection.usagePage !== touchscreenUsage.usagePage || collection.usage !== touchscreenUsage.usage) continue;
      const layout = describeReport(report);
      if (layout) reports.set(id, layout);
    }
  }
  for (const id of reports.keys()) {
    if (reportCounts.get(id) !== 1) reports.delete(id);
  }
  if (!reports.size) return null;

  let contact = null;
  return {
    cancel() {
      if (contact) contact.ignored = true;
    },
    read({ reportId, data }, enabled = true) {
      const layout = reports.get(reportId);
      if (!layout || data.byteLength !== layout.bytes) return;

      if (!readField(data, layout.tip)) {
        if (contact?.reportId !== reportId) return;
        const { dx, dy, travel, ignored } = contact;
        contact = null;
        if (ignored || !enabled) return;
        if (Math.abs(dy) >= 0.12 && Math.abs(dy) > 1.5 * Math.abs(dx)) return dy > 0 ? "swipeDown" : "swipeUp";
        if (Math.abs(dx) >= 0.12 && Math.abs(dx) > 1.5 * Math.abs(dy)) return dx > 0 ? "swipeRight" : "swipeLeft";
        if (travel <= 0.035) return "tap";
        return;
      }

      const x = readField(data, layout.x);
      const y = readField(data, layout.y);
      const multiple = layout.count && readField(data, layout.count) > 1;
      contact ??= { reportId, x, y, dx: 0, dy: 0, travel: 0 };
      if (contact.reportId !== reportId || !enabled || multiple) contact.ignored = true;
      if (contact.reportId !== reportId) return;
      contact.dx = (x - contact.x) / (layout.x.maximum - layout.x.minimum);
      contact.dy = (y - contact.y) / (layout.y.maximum - layout.y.minimum);
      contact.travel = Math.max(contact.travel, Math.hypot(contact.dx, contact.dy));
    }
  };
}
