// v60（游戏 1.2）节点 → v46（本项目 schema/header 所在带）形态的规范化。
//
// 解析器 4.1.2 能读 v60，但 v60 有三类属性的结构与 v46 不同，直接塞进 v46 头写回会崩
// （`Cannot read properties of undefined (reading 'propertyName')`）：
//   1. 库存 mInventoryStacks / mArbitrarySlotSizes / mAllowedItemDescriptors —— v60 少了 structTag
//   2. FGFactoryLegs.mCachedFeetOffset —— v60 特有，v46 写不出
//   3. mSplineData —— v60 的 ArrayProperty 外壳缺 structTag，样条点的 propertyTagType 多了 /Script 节点
// 规范化 = 把这三处换成 v46 形态；其余属性双向兼容，原样保留。
// 实测：精炼厂C（v60，77 对象）规范化后写入/回读一致，5 个样条的点数全部保留。
// 局限：只验证过「带这条蓝图的属性种类」。遇到新属性形态需扩充本文件并重测。

// v46 精炼厂样本：5 个完整点占 1470 字节。带子骨架的 values 在提取时已清空。
const V46_POINT_BYTES = 1470 / 5;

export function setV46Spline(actor, path, template = actor.properties.mSplineData.values[0]) {
  const {translation:origin} = actor.transform;
  const data = actor.properties.mSplineData;
  data.values = path.map(({p,arrive,leave}) => {
    const point = structuredClone(template);
    point.properties.Location.value = {x:p.x-origin.x, y:p.y-origin.y, z:p.z-origin.z};
    point.properties.ArriveTangent.value = arrive;
    point.properties.LeaveTangent.value = leave;
    return point;
  });
  data.structTag.binarySize = data.values.length * V46_POINT_BYTES;
}

export function v46SplineIssue(actor, checkedHoles=false) {
  const data = actor.properties?.mSplineData;
  if (!Array.isArray(data?.values) || data.values.length < 2 || data.structTag?.binarySize !== data.values.length * V46_POINT_BYTES)
    return '样条字节数或点数异常';
  for (const point of data.values) {
    if (point?.type!=='SplinePointData' || Object.keys(point.properties??{}).length!==3) return '样条点字段异常';
    for (const key of ['Location','ArriveTangent','LeaveTangent']) {
      const field=point.properties[key], tag=field?.propertyTagType;
      if (field?.type!=='StructProperty' || field.name!==key || tag?.name!=='StructProperty' ||
          tag.children?.[0]?.name!=='Vector' || !['x','y','z'].every(k=>Number.isFinite(field.value?.[k])))
        return `样条点 ${key} 异常`;
    }
  }
  if (/Build_Pipeline/.test(actor.typePath)) {
    const slots = actor.properties.mSnappedPassthroughs?.values;
    if (!Array.isArray(slots) || slots.length !== 2 || (!checkedHoles && slots.some(s => s?.levelName !== '' || s?.pathName !== '')))
      return '新增管道应有两个空穿孔槽';
  }
}

/** 从一个 v46 真实蓝图解析结果里提取各类外壳模板。传 Parser 读出来的对象数组。 */
export function makeNormalizer(schema, v46Objects) {
  const skMachine = Object.values(schema.machines).find((m) =>
    m.objects.some((o) => o.instanceName.endsWith('.InputInventory')),
  );
  const skStacks = skMachine?.objects.find((o) => o.instanceName.endsWith('.InputInventory'))?.properties?.mInventoryStacks;

  // v46 带样条的真实对象：提供 mSplineData 外壳（含 structTag）
  const v46Spline = v46Objects.find((o) => o.properties?.mSplineData?.values?.length);
  if (!v46Spline) throw new Error('v46 样本里找不到带样条的对象，无法确定 mSplineData 外壳');
  const splineShell = structuredClone(v46Spline.properties.mSplineData);
  const perPoint = splineShell.structTag.binarySize / v46Spline.properties.mSplineData.values.length;

  const mkPoint = (loc, arrive, leave, tpl) => {
    const p = structuredClone(tpl);
    p.properties.Location.value = { x: loc.x, y: loc.y, z: loc.z };
    p.properties.ArriveTangent.value = { x: arrive?.x ?? 0, y: arrive?.y ?? 0, z: arrive?.z ?? 0 };
    p.properties.LeaveTangent.value = { x: leave?.x ?? 0, y: leave?.y ?? 0, z: leave?.z ?? 0 };
    return p;
  };

  // ByteProperty 的 value 在 v60 里只剩 {value:N}，缺 type；写回 v46 头时
  // FPropertyTag.writeFromProperty 要读 value.type，undefined 会崩（writeString）。
  // 补成 'None'（游戏里 mColorSlot 等枚举槽的合法类型，和 extract-sign.mjs 一致）。
  const fixByte = (props) => {
    for (const v of Object.values(props ?? {})) {
      if (v?.type === 'ByteProperty' && v.value && v.value.type === undefined) v.value.type = 'None';
      if (v?.type === 'StructProperty') fixByte(v.value?.properties);
      if (Array.isArray(v?.values)) for (const x of v.values) fixByte(x?.properties);
    }
  };

  /** 就地规范化一条 v60 对象，返回同一对象。 */
  return function normalize(o) {
    const p = o.properties ?? {};
    fixByte(p);
    // 1. 库存：换成 v46 空数组形态（机器本来就不该带残留物品）
    if (p.mInventoryStacks && skStacks) p.mInventoryStacks = structuredClone(skStacks);
    if (p.mArbitrarySlotSizes) delete p.mArbitrarySlotSizes;
    if (p.mAllowedItemDescriptors) delete p.mAllowedItemDescriptors;
    // 2. 腿偏移：v60 特有，删掉
    delete p.mCachedFeetOffset;
    // 3. 样条：v46 外壳 + v46 splinePoint 模板逐点重建
    if (p.mSplineData) {
      const pts = (p.mSplineData.values ?? []).map((v) =>
        mkPoint(
          v.properties.Location.value,
          v.properties.ArriveTangent?.value,
          v.properties.LeaveTangent?.value,
          schema.splinePoint,
        ),
      );
      const shell = structuredClone(splineShell);
      shell.values = pts;
      shell.structTag.binarySize = pts.length * perPoint;
      p.mSplineData = shell;
    }
    return o;
  };
}
