import { hasProductTerm } from "../../../discovery/product-intent";
import type { IndustryRule, PackManifest } from "../pack-manifest";
import { culturalFineArtRoot } from "../vertical/tibetan-thangka-pack";

/**
 * 声明式内置行业知识包目录（树状继承：child -> parent -> general_b2b）。
 * 彻底替代 domain-resolver.ts 等运行时的光伏硬编码：光伏（solar_pv）、金属加工、工业机械、
 * 包装设备、医疗器械均以标准 Pack v1 IndustryManifest 声明，经 `validatePackManifest` 校验。
 */
export interface BuiltinIndustryPackEntry {
  readonly slug: string;
  readonly packKey: string;
  readonly parentSlug: string | null;
  readonly matchKeywords: readonly string[];
  readonly manifest: PackManifest;
  readonly content: string;
}

function makeIndustryManifest(input: {
  readonly slug: string;
  readonly title: string;
  readonly description: string;
  readonly rule: IndustryRule;
  readonly markets?: readonly string[];
}): PackManifest {
  return {
    packKey: `industry.${input.slug}`,
    packType: "industry",
    version: "1.0.0",
    title: input.title,
    description: input.description,
    priorityClass: "industry",
    tags: {
      industries: [input.slug],
      ...(input.markets && input.markets.length > 0 ? { markets: input.markets } : {}),
    },
    owner: "OWN-BUYER-BE",
    license: "Proprietary",
    rules: [input.rule],
    sources: [
      {
        label: "GainOS Declarative Industry Pack Catalog (ISIC Rev.4)",
        url: "https://unstats.un.org/unsd/classifications/Econ/isic",
        retrievedAt: "2026-11-29",
      },
    ],
    exitPlan: "行业覆盖演进时按语义版本迭代；180 天未被引用则由运营归档。",
  };
}

export const BUILTIN_INDUSTRY_PACKS: readonly BuiltinIndustryPackEntry[] = Object.freeze([
  {
    slug: "general_b2b",
    packKey: "industry.general_b2b",
    parentSlug: null,
    matchKeywords: ["general", "b2b", "wholesale", "distribution", "trading", "trade"],
    manifest: makeIndustryManifest({
      slug: "general_b2b",
      title: "通用 B2B 贸易与工业分销父包",
      description: "所有细分行业包与冷门行业 DRAFT 自动合成包的根基线，提供通用 B2B 买家角色、同行排除提示与通用商业词根。",
      rule: {
        id: "general-b2b-taxonomy",
        taxonomy: { scheme: "ISIC Rev.4", codes: ["C", "G46"] },
        buyerRoles: [
          "Head of Procurement / Purchasing Manager",
          "Managing Director / Owner",
          "Supply Chain Director",
          "Technical Director / Engineering Manager",
        ],
        terminology: ["B2B distributor", "wholesale", "importer", "system integrator", "OEM buyer"],
        regulations: [
          { jurisdiction: "GLOBAL", note: "仅采集公开企业实体信息与合法 B2B 联系方式，严守目标国 D3 外联与退订红线。" },
        ],
        peerExclusionHints: [
          "排除纯 B2C 零售门店、综合电商平台、纯软件/IT 咨询外包与新闻媒体门户",
          "排除与卖方处于同上游制造环节的直接竞争工厂（除非 ICP 明确指定 OEM 配套厂）",
        ],
        domainSldKeywords: [
          "technologies", "technology", "solutions", "services", "service", "systems", "system",
          "distribution", "distribuidora", "engineering", "industries", "industrial", "international",
          "holdings", "holding", "partners", "ventures", "trading", "capital", "europe", "europa",
          "global", "direct", "online", "group", "works", "smart", "world", "tech", "labs",
          "plus", "corp", "inc", "ltd", "pro", "net", "web", "hq",
        ],
        excludedDirectoryHosts: [
          "kompass.com", "europages.com", "dnb.com", "crunchbase.com", "pitchbook.com",
        ],
        queryKeywords: ["distributor", "wholesaler", "importer", "industrial supplier"],
        certifications: ["ISO 9001"],
        tradeFairs: [],
      },
    }),
    content: "通用 B2B 父行业包：提供分销/采购角色基线、同行制造排除提示及通用商业域名词根。",
  },
  {
    slug: "industrial_manufacturing",
    packKey: "industry.industrial_manufacturing",
    parentSlug: "general_b2b",
    matchKeywords: ["manufacturing", "industrial", "factory", "oem", "hardware", "equipment", "工业", "制造"],
    manifest: makeIndustryManifest({
      slug: "industrial_manufacturing",
      title: "工业制造与装备父包",
      description: "工业装备、机电、材料与加工制造行业的通用继承父包，提供 CE/ISO 认证基线、工业渠道目录排除与工程角色词表。",
      rule: {
        id: "industrial-manufacturing-taxonomy",
        parentIndustry: "general_b2b",
        taxonomy: { scheme: "ISIC Rev.4", codes: ["C25", "C27", "C28"] },
        buyerRoles: [
          "Head of Procurement / Strategic Buyer",
          "Plant Manager / Operations Director",
          "Technical Director / Chief Engineer",
          "Managing Director / Geschäftsführer",
        ],
        terminology: ["industrial distributor", "OEM integrator", "equipment dealer", "spare parts", "MRO"],
        regulations: [
          { jurisdiction: "EU", note: "工业设备出口欧盟需核验 CE 符合性声明及机械指令（Machinery Regulation）。" },
        ],
        peerExclusionHints: [
          "排除纯信息黄页、工业目录门户、B2B 撮合站及上游同品类整机代工同行",
        ],
        domainSldKeywords: [
          "machinery", "machine", "machines", "manufacturing", "factory", "parts", "components",
          "automation", "robotics", "controls", "electric", "electrical", "mechanics", "mechanical",
          "tools", "tooling", "equip", "equipment", "supply", "supplies", "infra",
        ],
        excludedDirectoryHosts: [
          "directindustry.com", "industrystock.com", "machinio.com", "thomasnet.com",
        ],
        queryKeywords: ["industrial distributor", "equipment dealer", "MRO supplier", "OEM distributor"],
        certifications: ["ISO 9001", "CE", "UL"],
        tradeFairs: ["Hannover Messe"],
      },
    }),
    content: "工业制造父包：覆盖机电与工业装备分销商/系统集成商的认证、目录排除与采购技术角色。",
  },
  {
    slug: "clean_energy",
    packKey: "industry.clean_energy",
    parentSlug: "industrial_manufacturing",
    matchKeywords: ["clean energy", "renewable", "energy storage", "bess", "wind", "microgrid", "新能源", "储能"],
    manifest: makeIndustryManifest({
      slug: "clean_energy",
      title: "新能源与储能行业父包",
      description: "清洁能源、储能系统（BESS）、风电与微电网下游分销商/EPC 集成商继承父包。",
      rule: {
        id: "clean-energy-taxonomy",
        parentIndustry: "industrial_manufacturing",
        taxonomy: { scheme: "ISIC Rev.4", codes: ["C27", "D35"] },
        buyerRoles: [
          "Head of Sourcing / Procurement Manager",
          "EPC Project Director / Technical Manager",
          "Managing Director / Founder",
        ],
        terminology: ["renewable energy", "energy storage", "BESS", "EPC contractor", "grid integration"],
        regulations: [
          { jurisdiction: "EU", note: "电网并网及储能系统须符合 CE / VDE / IEC 安全与并网规范。" },
        ],
        peerExclusionHints: [
          "排除国家电网垄断运营商、电力监管机构及上游电芯/逆变器竞争制造商",
        ],
        domainSldKeywords: [
          "renewables", "renewable", "energies", "energy", "energie", "storage", "battery",
          "power", "clean", "green", "renew", "grid", "bess", "wind", "eco",
        ],
        excludedDirectoryHosts: ["energy-storage.news"],
        queryKeywords: ["renewable energy distributor", "energy storage EPC", "BESS integrator"],
        certifications: ["IEC 62619", "UL 9540", "CE", "UN38.3"],
        tradeFairs: ["ees Europe", "RE+"],
      },
    }),
    content: "新能源父包：覆盖可再生能源与储能（BESS）下游 EPC、分销商及并网工程商。",
  },
  {
    slug: "solar_pv",
    packKey: "industry.solar_pv",
    parentSlug: "clean_energy",
    matchKeywords: [
      "solar", "pv", "photovoltaic", "photovoltaik", "photovoltaikanlage", "photovoltaikanlagen",
      "fotovoltaico", "solaire", "光伏", "太阳能", "光伏组件", "太阳能组件",
    ],
    manifest: makeIndustryManifest({
      slug: "solar_pv",
      title: "光伏与光储分销/EPC 行业包",
      description: "光伏组件、逆变器与光储系统下游批发分销商、EPC 承包商与安装商声明式能力包，彻底取代 domain-resolver 硬编码。",
      rule: {
        id: "solar-pv-taxonomy",
        parentIndustry: "clean_energy",
        taxonomy: { scheme: "ISIC Rev.4", codes: ["C2610", "C2790", "D3510"] },
        buyerRoles: [
          "Head of Module Procurement / Einkaufsleiter",
          "EPC Technical Director / Solar Project Manager",
          "Managing Director / Geschäftsführer",
          "Supply Chain & Sourcing Manager",
        ],
        terminology: [
          "photovoltaic distributor", "solar wholesaler", "Photovoltaik Großhandel",
          "moduli fotovoltaici", "EPC contractor", "commercial rooftop solar", "utility-scale PV",
        ],
        regulations: [
          { jurisdiction: "EU", note: "光伏组件与逆变器出口欧洲需关注 IEC 61215 / IEC 61730 / TÜV / VDE 与 WEEE 回收合规。" },
          { jurisdiction: "GB", note: "英国户用及工商业光伏项目优先认 MCS 认证。" },
          { jurisdiction: "AU", note: "澳大利亚市场需核验 CEC 列名。" },
        ],
        peerExclusionHints: [
          "排除上游硅料/硅片/电池片/光伏组件制造同行（cell/wafer/module OEM factory）",
          "排除光伏行业资讯媒体与名录站（enfsolar / pv-magazine / pv-tech / intersolar / solarquotes）",
        ],
        domainSldKeywords: ["photovoltaik", "photovoltaic", "solar", "pv", "bess"],
        excludedDirectoryHosts: [
          "enfsolar.com", "intersolar.de", "solarquotes.com.au", "pv-magazine.com", "pv-tech.org",
        ],
        queryKeywords: [
          "solar distributor", "Photovoltaik Großhandel", "grossista fotovoltaico",
          "distribuidor solar", "solar EPC contractor",
        ],
        certifications: ["IEC 61215", "IEC 61730", "TÜV", "UL 61730", "MCS", "CEC", "INMETRO", "VDE"],
        tradeFairs: ["Intersolar Europe", "RE+", "KEY Energy Rimini", "All-Energy Australia", "Intersolar South America"],
      },
    }),
    content: "光伏与光储行业包：定义光伏分销商/EPC 检索词、行业名录排除（ENF/Intersolar/PV-Magazine）、上游同行排除与认证基线。",
  },
  {
    slug: "metal_fabrication",
    packKey: "industry.metal_fabrication",
    parentSlug: "industrial_manufacturing",
    matchKeywords: ["metal", "fabrication", "sheet metal", "cnc", "machining", "stamping", "welding", "金属", "钣金", "机加工"],
    manifest: makeIndustryManifest({
      slug: "metal_fabrication",
      title: "金属加工与钣金机加工行业包",
      description: "金属加工、钣金、CNC 机加工、冲压与焊接件的下游工业采购与分销行业包。",
      rule: {
        id: "metal-fabrication-taxonomy",
        parentIndustry: "industrial_manufacturing",
        taxonomy: { scheme: "ISIC Rev.4", codes: ["C25", "C28"] },
        buyerRoles: [
          "Geschäftsführer / Managing Director",
          "Head of Production / Fertigungsleitung",
          "Procurement / Einkauf",
          "Technical Director / Technische Leitung",
        ],
        terminology: [
          "Lohnfertigung", "Blechbearbeitung", "CNC-Fräsen", "Laserschneiden",
          "Schweißen", "Metallverarbeitung", "sheet metal fabrication", "precision machining",
        ],
        regulations: [
          { jurisdiction: "EU", note: "承压与结构件需关注 EN 1090 / ISO 3834 焊接与材料溯源证书（EN 10204 3.1）。" },
        ],
        peerExclusionHints: [
          "排除纯同质外协机加工同行（当卖方寻找终端设备主机厂 OEM 买家时）及钢贸资讯门户",
        ],
        domainSldKeywords: ["metal", "metall", "steel", "stahl", "cnc", "laser", "welding", "machining", "fab"],
        excludedDirectoryHosts: ["metalbulletin.com", "steelmint.com"],
        queryKeywords: ["sheet metal OEM buyer", "precision machining buyer", "Metallverarbeitung", "Blechbearbeitung"],
        certifications: ["ISO 9001", "ISO 3834", "EN 1090", "IATF 16949"],
        tradeFairs: ["EuroBLECH", "EMO Hannover", "FABTECH"],
      },
    }),
    content: "金属加工行业包：覆盖钣金、CNC 机加工与焊接件下游设备商/工业采购商的术语、认证与角色。",
  },
  {
    slug: "industrial_machinery",
    packKey: "industry.industrial_machinery",
    parentSlug: "industrial_manufacturing",
    matchKeywords: [
      "machinery", "cnc machine", "pump", "valve", "hydraulic", "pneumatic", "compressor",
      "conveyor", "automation", "robotics", "机械", "机床", "泵阀", "液压", "自动化",
    ],
    manifest: makeIndustryManifest({
      slug: "industrial_machinery",
      title: "工业机械与流体/自动化装备行业包",
      description: "机床、泵阀、液压气动、空压机、输送与产线自动化设备的海外代理商、分销商与工程集成商声明式能力包。",
      rule: {
        id: "industrial-machinery-taxonomy",
        parentIndustry: "industrial_manufacturing",
        taxonomy: { scheme: "ISIC Rev.4", codes: ["C281", "C282"] },
        buyerRoles: [
          "Head of Procurement / Technical Buyer",
          "Engineering Director / Plant Maintenance Manager",
          "Managing Director / Commercial Director",
          "Automation Systems Integrator Lead",
        ],
        terminology: [
          "industrial machinery distributor", "hydraulic components", "pumps and valves",
          "factory automation", "Maschinenbau Handel", "strojírenství distributor",
        ],
        regulations: [
          { jurisdiction: "EU", note: "工业机械出口欧盟须满足 CE 机械法规（EU 2023/1230）与 ISO 13849 安全等级。" },
          { jurisdiction: "US", note: "北美工业设备常要求 UL / ANSI / OSHA 电气与机械安全合规。" },
        ],
        peerExclusionHints: [
          "排除二手设备拍卖平台（Machinio/Surplex）、通用机械黄页目录与同品类整机竞争制造厂",
        ],
        domainSldKeywords: [
          "machinery", "machine", "machines", "maschinen", "pump", "pumps", "valve", "valves",
          "hydraulic", "hydraulics", "pneumatic", "automation", "robotics", "stroje", "technik",
        ],
        excludedDirectoryHosts: [
          "directindustry.com", "machinio.com", "surplex.com", "exapro.com", "industrystock.com",
        ],
        queryKeywords: [
          "industrial machinery distributor", "hydraulic valve wholesaler",
          "factory automation integrator", "Maschinenbau Vertrieb",
        ],
        certifications: ["CE", "ISO 9001", "ISO 13849", "UL", "ATEX", "API 6D"],
        tradeFairs: ["Hannover Messe", "EMO Hannover", "IMTS Chicago", "MSV Brno"],
      },
    }),
    content: "工业机械行业包：面向全球机床、泵阀、液压与自动化装备的代理商、工程集成商及工业维护采购。",
  },
  {
    slug: "packaging_equipment",
    packKey: "industry.packaging_equipment",
    parentSlug: "industrial_manufacturing",
    matchKeywords: [
      "packaging", "packing", "carton", "corrugated", "bottling", "filling", "labeling",
      "flexible packaging", "packaging machinery", "pouch", "包装", "包装机械", "灌装", "贴标", "纸箱",
    ],
    manifest: makeIndustryManifest({
      slug: "packaging_equipment",
      title: "包装机械与包装耗材行业包",
      description: "灌装机、贴标机、封箱机、软包装与瓦楞纸箱设备的海外经销商、食品医药工厂采购与包装集成商能力包。",
      rule: {
        id: "packaging-equipment-taxonomy",
        parentIndustry: "industrial_manufacturing",
        taxonomy: { scheme: "ISIC Rev.4", codes: ["C1702", "C2220", "C2829"] },
        buyerRoles: [
          "Packaging Procurement Manager / Head of Sourcing",
          "Packaging Engineering Manager / Production Director",
          "Supply Chain Director",
          "Managing Director / Owner",
        ],
        terminology: [
          "packaging machinery distributor", "filling and sealing line", "labeling equipment",
          "corrugated packaging", "flexible packaging", "Verpackungstechnik", "empaque industrial",
        ],
        regulations: [
          { jurisdiction: "EU", note: "食品接触级包装及设备须满足 EU 1935/2004、CE 及 BRCGS / ISO 22000 要求。" },
          { jurisdiction: "US", note: "美国食品与医药包装需核验 FDA 21 CFR 食品接触合规。" },
        ],
        peerExclusionHints: [
          "排除快递物流站点、零售文具包装店、行业展会资讯站（interpack/packworld/propakasia）与同品类包装机制造同行",
        ],
        domainSldKeywords: [
          "pack", "packs", "packing", "packaging", "carton", "box", "boxes", "bottle",
          "bottling", "filling", "label", "labeling", "pouch", "film", "wrap", "verpackung",
        ],
        excludedDirectoryHosts: [
          "packworld.com", "interpack.com", "propakasia.com", "packagingdigest.com", "packagingeurope.com",
        ],
        queryKeywords: [
          "packaging machinery distributor", "filling machine dealer",
          "Verpackungsmaschinen Händler", "distribuidor maquinaria empaque",
        ],
        certifications: ["CE", "ISO 9001", "ISO 22000", "BRCGS", "FDA", "FSC"],
        tradeFairs: ["interpack Düsseldorf", "PACK EXPO", "ProPak Asia", "FachPack"],
      },
    }),
    content: "包装设备与耗材行业包：覆盖灌装/贴标/封箱/软包经销商及食品日化医药终端制造采购。",
  },
  {
    slug: "medical_devices",
    packKey: "industry.medical_devices",
    parentSlug: "general_b2b",
    matchKeywords: [
      "medical", "medtech", "diagnostic", "ivd", "surgical", "dental", "hospital",
      "clinical", "healthcare", "医疗", "医用", "手术", "体外诊断", "医学诊断", "齿科", "牙科",
    ],
    manifest: makeIndustryManifest({
      slug: "medical_devices",
      title: "医疗器械与体外诊断行业包",
      description: "医疗器械、手术/齿科耗材与 IVD 体外诊断产品的持证进口分销商、医疗集团采购与 OEM 品牌方声明式能力包。",
      rule: {
        id: "medical-devices-taxonomy",
        parentIndustry: "general_b2b",
        taxonomy: { scheme: "ISIC Rev.4", codes: ["C2660", "C3250"] },
        buyerRoles: [
          "Regulatory Affairs & Quality Director",
          "Head of Medical Procurement / Sourcing",
          "Product Manager / Clinical Director",
          "Managing Director / CEO",
        ],
        terminology: [
          "medical device distributor", "healthcare importer", "surgical supplies",
          "IVD diagnostics", "Medizintechnik Vertrieb", "dispositivos médicos",
        ],
        regulations: [
          { jurisdiction: "EU", note: "出口欧盟医疗器械须具备 EU MDR (2017/745) 或 IVDR 合规与欧盟授权代表（EC REP）。" },
          { jurisdiction: "US", note: "出口美国须核验 FDA 510(k) / 设施注册与列名。" },
        ],
        peerExclusionHints: [
          "排除个人诊所/药房、患者科普网站、医院挂号平台及同品类医疗器械竞争制造厂",
        ],
        domainSldKeywords: [
          "med", "medi", "medical", "medtech", "health", "healthcare", "clinical",
          "surgical", "dental", "diagnostics", "diagnostic", "pharma", "bio", "biomed", "care",
        ],
        excludedDirectoryHosts: [
          "medicalexpo.com", "medica-tradefair.com", "bimedis.com", "medwrench.com",
        ],
        queryKeywords: [
          "medical device distributor", "hospital supplies importer",
          "Medizintechnik Großhandel", "distribuidor equipo médico",
        ],
        certifications: ["ISO 13485", "EU MDR", "IVDR", "FDA 510(k)", "CE", "MDSAP"],
        tradeFairs: ["MEDICA Düsseldorf", "Arab Health", "FIME Miami", "Hospitalar"],
      },
    }),
    content: "医疗器械行业包：面向持证医疗分销商与医疗设备进口商，内置 MDR/FDA/ISO 13485 合规与行业目录排除。",
  },
  {
    slug: "cultural_fine_art",
    packKey: culturalFineArtRoot.packKey,
    parentSlug: null,
    matchKeywords: [],
    manifest: culturalFineArtRoot,
    content: culturalFineArtRoot.description,
  },
]);

const BY_SLUG = new Map<string, BuiltinIndustryPackEntry>(
  BUILTIN_INDUSTRY_PACKS.map((entry) => [entry.slug, entry]),
);

export function getBuiltinIndustryPack(slugOrKey: string): BuiltinIndustryPackEntry | null {
  const cleaned = slugOrKey.trim().toLowerCase().replace(/^industry\./u, "");
  return BY_SLUG.get(cleaned) ?? null;
}

/** 根据自由文本行业描述匹配最具体的内置行业包（无命中返回 null，触发冷门行业 DRAFT 自动合成）。 */
export function matchBuiltinIndustryPack(rawIndustry: string | null | undefined): BuiltinIndustryPackEntry | null {
  if (!rawIndustry || typeof rawIndustry !== "string") return null;
  const normalized = rawIndustry.trim().toLowerCase().replace(/^industry\./u, "");
  if (!normalized) return null;
  const direct = BY_SLUG.get(normalized.replace(/[\s-]+/gu, "_"));
  if (direct) return direct;

  // 拉丁词按完整词匹配（PV 不命中 PVC），汉字与缩写相邻时保留边界（PV组件）。
  const searchable = normalized.replace(/(\p{Script=Han}+)/gu, " $1 ");
  // 优先匹配更具体的子行业包（跳过根父包 general_b2b，避免把冷门细分行业误判为已收录）。
  let best: { entry: BuiltinIndustryPackEntry; score: number } | null = null;
  for (const entry of BUILTIN_INDUSTRY_PACKS) {
    if (entry.slug === "general_b2b" || entry.slug === "industrial_manufacturing") continue;
    let score = 0;
    for (const kw of entry.matchKeywords) {
      if (hasProductTerm(searchable, [kw])) {
        score += kw.length >= 5 ? 3 : 2;
      }
    }
    if (score > 0 && (!best || score > best.score)) {
      best = { entry, score };
    }
  }
  return best?.entry ?? null;
}

/** 向上解析行业包继承链（从根父包到最具体子包，含防环保护）。 */
export function resolveIndustryInheritanceChain(
  leafSlug: string,
  extraBySlug?: ReadonlyMap<string, { readonly manifest: PackManifest; readonly parentSlug: string | null }>,
): readonly PackManifest[] {
  const chain: PackManifest[] = [];
  const visited = new Set<string>();
  let current: string | null = leafSlug.trim().toLowerCase().replace(/^industry\./u, "");
  while (current) {
    if (visited.has(current)) throw new Error(`Circular industry pack inheritance at industry.${current}`);
    visited.add(current);
    const extra: { readonly manifest: PackManifest; readonly parentSlug: string | null } | undefined =
      extraBySlug?.get(current);
    if (extra) {
      chain.push(extra.manifest);
      current = extra.parentSlug;
      continue;
    }
    const builtin = BY_SLUG.get(current);
    if (!builtin) {
      if (chain.length > 0) throw new Error(`Unknown industry parent pack industry.${current}`);
      break;
    }
    chain.push(builtin.manifest);
    current = builtin.parentSlug;
  }
  return chain.reverse();
}
