/**
 * 自动生成的官方 IPC–NACE 行业与专利分类对照表（严禁手工随意篡改，由官方工作论文 Annex 1 与 Table 1/2 固化）。
 *
 * 来源出处：
 *   Van Looy, B., Schmoch, U., Vereyen, C., Neuhäusler, P., Frietsch, R., & Callaert, J. (2026).
 *   "Working paper on the IPC-NACE concordance update: Conversion from NACE 2.0 to NACE 2.1" (23-09-2026).
 *   Research Division INCENTIM / ECOOM (KU Leuven) & Fraunhofer ISI.
 *   DOI: https://doi.org/10.5281/zenodo.22937267
 *   License: Creative Commons Attribution 4.0 International (CC BY 4.0, https://creativecommons.org/licenses/by/4.0/)
 *   Source PDF SHA-256: ad605257a24ccda01e891aefd10d89401474de29cfc5c3a2c658240c1b39ce1c
 *
 * 说明：
 *   - 涵盖 Annex 1 全部 72 个 NACE 2.1 三位/二位类目、709 条 IPC–NACE 映射（覆盖 653 个独立 4 位 IPC 小类）；
 *   - 附带同论文 Table 1 / Table 2 明确记载的 NACE 2.0 兼容增补（共 9 个类目、18 个 IPC 小类），确保同时兼容欧洲工商主档现行 NACE Rev. 2.0 与新标准 NACE Rev. 2.1；
 *   - CPC 与 IPC 在 A–H 部的 4 位小类层级基本一一对应（另含 H10 新兴半导体小类已完整收录在 26.1）。
 */

export interface IpcNaceConcordanceSourceMetadata {
  readonly title: string;
  readonly authors: string;
  readonly institutions: string;
  readonly publishedDate: string;
  readonly doi: string;
  readonly sourceUrl: string;
  readonly license: string;
  readonly licenseUrl: string;
  readonly sourcePdfSha256: string;
  readonly naceEntryCount: number;
  readonly ipcLinkCount: number;
  readonly uniqueIpcSubclassCount: number;
}

export interface IpcNaceConcordanceRecord {
  readonly naceCode: string;
  readonly naceDivision: string;
  readonly naceTitle: string;
  readonly ipcPrefixes: ReadonlyArray<string>;
}

export const IPC_NACE_CONCORDANCE_SOURCE_METADATA: IpcNaceConcordanceSourceMetadata = {
  title: 'Working paper on the IPC-NACE concordance update: Conversion from NACE 2.0 to NACE 2.1',
  authors: 'Bart Van Looy, Ulrich Schmoch, Caro Vereyen, Peter Neuhäusler, Rainer Frietsch, Julie Callaert',
  institutions: 'INCENTIM / ECOOM (KU Leuven) & Fraunhofer ISI',
  publishedDate: '2026-09-23',
  doi: '10.5281/zenodo.22937267',
  sourceUrl: 'https://zenodo.org/records/22937267',
  license: 'CC BY 4.0',
  licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
  sourcePdfSha256: 'ad605257a24ccda01e891aefd10d89401474de29cfc5c3a2c658240c1b39ce1c',
  naceEntryCount: 72,
  ipcLinkCount: 709,
  uniqueIpcSubclassCount: 653,
};

export const IPC_NACE21_CONCORDANCE_RECORDS: ReadonlyArray<IpcNaceConcordanceRecord> = [
  {
    "naceCode": "10",
    "naceDivision": "10",
    "naceTitle": "Manufacture of food products",
    "ipcPrefixes": [
      "A01H",
      "A21D",
      "A23B",
      "A23C",
      "A23D",
      "A23F",
      "A23G",
      "A23J",
      "A23K",
      "A23L",
      "A23L3/",
      "A23P",
      "C12J",
      "C13F",
      "C13J",
      "C13K"
    ]
  },
  {
    "naceCode": "10.5",
    "naceDivision": "10",
    "naceTitle": "Manufacture of dairy products and edible ice",
    "ipcPrefixes": [
      "A01J"
    ]
  },
  {
    "naceCode": "10.8",
    "naceDivision": "10",
    "naceTitle": "Manufacture of other food products",
    "ipcPrefixes": [
      "C13B"
    ]
  },
  {
    "naceCode": "11",
    "naceDivision": "11",
    "naceTitle": "Manufacture of beverages",
    "ipcPrefixes": [
      "A23L2/",
      "C12C",
      "C12F",
      "C12G",
      "C12H"
    ]
  },
  {
    "naceCode": "12",
    "naceDivision": "12",
    "naceTitle": "Manufacture of tobacco products",
    "ipcPrefixes": [
      "A24B",
      "A24D",
      "A24F"
    ]
  },
  {
    "naceCode": "13",
    "naceDivision": "13",
    "naceTitle": "Manufacture of textiles",
    "ipcPrefixes": [
      "D04D",
      "D04G",
      "D04H",
      "D06C",
      "D06J",
      "D06M",
      "D06N",
      "D06P",
      "D06Q"
    ]
  },
  {
    "naceCode": "14",
    "naceDivision": "14",
    "naceTitle": "Manufacture of wearing apparel",
    "ipcPrefixes": [
      "A41B",
      "A41C",
      "A41D",
      "A41F"
    ]
  },
  {
    "naceCode": "15",
    "naceDivision": "15",
    "naceTitle": "Manufacture of leather and related products of other materials",
    "ipcPrefixes": [
      "A43B",
      "A43C",
      "B68B",
      "B68C"
    ]
  },
  {
    "naceCode": "16",
    "naceDivision": "16",
    "naceTitle": "Manufacture of wood and of products of wood and cork, except furniture; manufacture of articles of straw and plaiting materials",
    "ipcPrefixes": [
      "B27D",
      "B27H",
      "B27M",
      "B27N"
    ]
  },
  {
    "naceCode": "17",
    "naceDivision": "17",
    "naceTitle": "Manufacture of paper and paper products",
    "ipcPrefixes": [
      "B42F",
      "D21C",
      "D21H",
      "D21J"
    ]
  },
  {
    "naceCode": "18.1",
    "naceDivision": "18",
    "naceTitle": "Printing and Service Activities Related to Printing",
    "ipcPrefixes": [
      "B41M",
      "B42D",
      "B44F"
    ]
  },
  {
    "naceCode": "19",
    "naceDivision": "19",
    "naceTitle": "Manufacture of coke and refined petroleum products",
    "ipcPrefixes": [
      "C10G",
      "C10L"
    ]
  },
  {
    "naceCode": "19.1",
    "naceDivision": "19",
    "naceTitle": "Manufacture of coke oven products",
    "ipcPrefixes": [
      "C10B"
    ]
  },
  {
    "naceCode": "19.2",
    "naceDivision": "19",
    "naceTitle": "Manufacture of refined petroleum products and fossil fuel products",
    "ipcPrefixes": [
      "C10C"
    ]
  },
  {
    "naceCode": "20.1",
    "naceDivision": "20",
    "naceTitle": "Manufacture of Basic Chemicals, Fertilisers and Nitrogen Compounds, Plastics and Synthetic Rubber in Primary Forms",
    "ipcPrefixes": [
      "B01J",
      "B09B",
      "B09C",
      "C01B",
      "C01C",
      "C01D",
      "C01F",
      "C01G",
      "C02F",
      "C05B",
      "C05C",
      "C05D",
      "C05F",
      "C05G",
      "C07B",
      "C07C",
      "C07F",
      "C08B",
      "C08F",
      "C08G",
      "C08J",
      "C08K",
      "C08L",
      "C09B",
      "C09C",
      "C09K",
      "C10H",
      "C10J",
      "C10K",
      "C12S",
      "C25B",
      "F17C",
      "F17D",
      "F25J",
      "G21F"
    ]
  },
  {
    "naceCode": "20.2",
    "naceDivision": "20",
    "naceTitle": "Manufacture of pesticides, disinfectants and other agrochemical products",
    "ipcPrefixes": [
      "A01N",
      "A01P"
    ]
  },
  {
    "naceCode": "20.3",
    "naceDivision": "20",
    "naceTitle": "Manufacture of paints, varnishes and similar coatings, printing ink and mastics",
    "ipcPrefixes": [
      "B27K",
      "C09D"
    ]
  },
  {
    "naceCode": "20.4",
    "naceDivision": "20",
    "naceTitle": "Manufacture of washing, cleaning and polishing preparations",
    "ipcPrefixes": [
      "A61K8/",
      "A61Q",
      "C09F",
      "C11D",
      "D06L"
    ]
  },
  {
    "naceCode": "20.5",
    "naceDivision": "20",
    "naceTitle": "Manufacture of other chemical products",
    "ipcPrefixes": [
      "A62D",
      "C06B",
      "C06C",
      "C06D",
      "C07G",
      "C08H",
      "C09G",
      "C09H",
      "C09J",
      "C10M",
      "C10N",
      "C11B",
      "C11C",
      "C14C",
      "C23F",
      "C23G",
      "C40B",
      "D01C",
      "F42B",
      "F42D"
    ]
  },
  {
    "naceCode": "20.6",
    "naceDivision": "20",
    "naceTitle": "Manufacture of man-made fibres",
    "ipcPrefixes": [
      "D01F"
    ]
  },
  {
    "naceCode": "21",
    "naceDivision": "21",
    "naceTitle": "Manufacture of basic pharmaceutical products and pharmaceutical preparations",
    "ipcPrefixes": [
      "A61K",
      "A61K40/",
      "A61P",
      "C07D",
      "C07H",
      "C07J",
      "C07K",
      "C12N",
      "C12P",
      "C12Q"
    ]
  },
  {
    "naceCode": "22",
    "naceDivision": "22",
    "naceTitle": "Manufacture of rubber and plastic products",
    "ipcPrefixes": [
      "B29C",
      "B29D",
      "B60C",
      "B67D"
    ]
  },
  {
    "naceCode": "22.1",
    "naceDivision": "22",
    "naceTitle": "Manufacture of rubber products",
    "ipcPrefixes": [
      "C08C"
    ]
  },
  {
    "naceCode": "22.2",
    "naceDivision": "22",
    "naceTitle": "Manufacture of plastic products",
    "ipcPrefixes": [
      "B29B"
    ]
  },
  {
    "naceCode": "23",
    "naceDivision": "23",
    "naceTitle": "Manufacture of Other Non-Metallic Mineral Products",
    "ipcPrefixes": [
      "B32B"
    ]
  },
  {
    "naceCode": "23.1",
    "naceDivision": "23",
    "naceTitle": "Manufacture of glass and glass products",
    "ipcPrefixes": [
      "C03B",
      "C03C"
    ]
  },
  {
    "naceCode": "23.3",
    "naceDivision": "23",
    "naceTitle": "Manufacture of clay building materials",
    "ipcPrefixes": [
      "B28B",
      "B28C"
    ]
  },
  {
    "naceCode": "23.4",
    "naceDivision": "23",
    "naceTitle": "Manufacture of other porcelain and ceramic products",
    "ipcPrefixes": [
      "E03D"
    ]
  },
  {
    "naceCode": "23.5",
    "naceDivision": "23",
    "naceTitle": "Manufacture of cement, lime and plaster",
    "ipcPrefixes": [
      "C04B"
    ]
  },
  {
    "naceCode": "24",
    "naceDivision": "24",
    "naceTitle": "Manufacture of basic metals",
    "ipcPrefixes": [
      "B21C",
      "B22D",
      "C21B",
      "C21C",
      "C21D",
      "C22B",
      "C22C",
      "C22F",
      "C25C",
      "C25F"
    ]
  },
  {
    "naceCode": "24.4",
    "naceDivision": "24",
    "naceTitle": "Manufacture of basic precious and other non-ferrous metals",
    "ipcPrefixes": [
      "G21H"
    ]
  },
  {
    "naceCode": "25.1",
    "naceDivision": "25",
    "naceTitle": "Manufacture of structural metal products",
    "ipcPrefixes": [
      "A44B",
      "A47H",
      "B21G",
      "E06C",
      "F27D"
    ]
  },
  {
    "naceCode": "25.2",
    "naceDivision": "25",
    "naceTitle": "Manufacture of tanks, reservoirs and containers of metal",
    "ipcPrefixes": [
      "B01B",
      "F16T",
      "F22G",
      "F24J",
      "G21B",
      "G21C",
      "G21D"
    ]
  },
  {
    "naceCode": "25.3",
    "naceDivision": "25",
    "naceTitle": "Manufacture of weapons and ammunition",
    "ipcPrefixes": [
      "B63G",
      "F41A",
      "F41B",
      "F41C",
      "F41F",
      "F41G",
      "F41H",
      "F41J",
      "F42C",
      "G21J"
    ]
  },
  {
    "naceCode": "25.4",
    "naceDivision": "25",
    "naceTitle": "Forging and shaping metal and powder metallurgy",
    "ipcPrefixes": [
      "B22F"
    ]
  },
  {
    "naceCode": "25.5",
    "naceDivision": "25",
    "naceTitle": "Treatment and coating of metals; machining",
    "ipcPrefixes": [
      "C23D",
      "C25D"
    ]
  },
  {
    "naceCode": "25.6",
    "naceDivision": "25",
    "naceTitle": "Manufacture of cutlery, tools and general hardware",
    "ipcPrefixes": [
      "E05B",
      "E05D",
      "E05F",
      "E06B"
    ]
  },
  {
    "naceCode": "25.9",
    "naceDivision": "25",
    "naceTitle": "Manufacture of other fabricated metal products",
    "ipcPrefixes": [
      "A01L",
      "E05C",
      "F16B"
    ]
  },
  {
    "naceCode": "26.1",
    "naceDivision": "26",
    "naceTitle": "Manufacture of Electronic Components and Boards",
    "ipcPrefixes": [
      "B81B",
      "B81C",
      "B82B",
      "B82Y",
      "C30B",
      "G11C",
      "H01C",
      "H01F",
      "H01G",
      "H01J",
      "H01L",
      "H05K",
      "H10B",
      "H10D",
      "H10F",
      "H10H",
      "H10K",
      "H10N"
    ]
  },
  {
    "naceCode": "26.2",
    "naceDivision": "26",
    "naceTitle": "Manufacture of computers and peripheral equipment",
    "ipcPrefixes": [
      "G02F",
      "G06C",
      "G06D",
      "G06E",
      "G06F",
      "G06G",
      "G06J",
      "G06N",
      "G06T",
      "G06V",
      "G09C"
    ]
  },
  {
    "naceCode": "26.3",
    "naceDivision": "26",
    "naceTitle": "Manufacture of communication equipment",
    "ipcPrefixes": [
      "G03H",
      "G08B",
      "H01Q",
      "H01S",
      "H03B",
      "H03C",
      "H03D",
      "H03G",
      "H03H",
      "H03J",
      "H03M",
      "H04B",
      "H04H",
      "H04J",
      "H04K",
      "H04L",
      "H04M",
      "H04N",
      "H04Q",
      "H04R",
      "H04S",
      "H04W"
    ]
  },
  {
    "naceCode": "26.4",
    "naceDivision": "26",
    "naceTitle": "Manufacture of consumer electronics",
    "ipcPrefixes": [
      "H03F",
      "H03K",
      "H03L"
    ]
  },
  {
    "naceCode": "26.5",
    "naceDivision": "26",
    "naceTitle": "Manufacture of measuring testing instruments, clocks and watches",
    "ipcPrefixes": [
      "F15C",
      "G01B",
      "G01C",
      "G01D",
      "G01F",
      "G01H",
      "G01J",
      "G01K",
      "G01L",
      "G01M",
      "G01N",
      "G01Q",
      "G01R",
      "G01S",
      "G01V",
      "G01W",
      "G04B",
      "G04C",
      "G04D",
      "G04F",
      "G04G",
      "G04R",
      "G05B",
      "G05F",
      "G08C",
      "G12B"
    ]
  },
  {
    "naceCode": "26.6",
    "naceDivision": "26",
    "naceTitle": "Manufacture of irradiation, electromedical and electrotherapeutic equipment",
    "ipcPrefixes": [
      "A61N",
      "G01T",
      "G21K",
      "H05G",
      "H05H"
    ]
  },
  {
    "naceCode": "26.7",
    "naceDivision": "26",
    "naceTitle": "Manufacture of optical instruments, magnetic and optical media and photographic equipment",
    "ipcPrefixes": [
      "G02B",
      "G02C",
      "G03B",
      "G03C"
    ]
  },
  {
    "naceCode": "27.1",
    "naceDivision": "27",
    "naceTitle": "Manufacture of Electric Motors, Generators, Transformers and Electricity Distribution and Control Apparatus",
    "ipcPrefixes": [
      "H02B",
      "H02J",
      "H02K",
      "H02N",
      "H02P",
      "H02S"
    ]
  },
  {
    "naceCode": "27.2",
    "naceDivision": "27",
    "naceTitle": "Manufacture of batteries and accumulators",
    "ipcPrefixes": [
      "H01M"
    ]
  },
  {
    "naceCode": "27.3",
    "naceDivision": "27",
    "naceTitle": "Manufacture of wiring and wiring devices",
    "ipcPrefixes": [
      "H01B",
      "H01H",
      "H01R",
      "H02G"
    ]
  },
  {
    "naceCode": "27.4",
    "naceDivision": "27",
    "naceTitle": "Manufacture of lighting equipment",
    "ipcPrefixes": [
      "F21H",
      "F21K",
      "F21L",
      "F21M",
      "F21P",
      "F21Q",
      "F21S",
      "F21V",
      "F21W",
      "F21Y",
      "H01K",
      "H05B"
    ]
  },
  {
    "naceCode": "27.5",
    "naceDivision": "27",
    "naceTitle": "Manufacture of domestic appliances",
    "ipcPrefixes": [
      "A45D",
      "A47G",
      "A47J",
      "A47L",
      "D06F"
    ]
  },
  {
    "naceCode": "27.9",
    "naceDivision": "27",
    "naceTitle": "Manufacture of other electrical equipment",
    "ipcPrefixes": [
      "B60M",
      "B61L",
      "G08G",
      "G10K",
      "H01P",
      "H01T",
      "H02H",
      "H02M",
      "H05C"
    ]
  },
  {
    "naceCode": "28.1",
    "naceDivision": "28",
    "naceTitle": "Manufacture of general-purpose machinery",
    "ipcPrefixes": [
      "A47K",
      "B23F",
      "E02B",
      "F01B",
      "F01C",
      "F01D",
      "F01K",
      "F01M",
      "F01N",
      "F01P",
      "F02C",
      "F02G",
      "F02K",
      "F03B",
      "F03C",
      "F03D",
      "F03G",
      "F04B",
      "F04C",
      "F04D",
      "F15B",
      "F16C",
      "F16D",
      "F16F",
      "F16H",
      "F16K",
      "F16M",
      "F23R",
      "G05D",
      "G05G"
    ]
  },
  {
    "naceCode": "28.2",
    "naceDivision": "28",
    "naceTitle": "Manufacture of other general-purpose machinery",
    "ipcPrefixes": [
      "A62C",
      "B01D",
      "B01D1/",
      "B01D11/",
      "B01D12/",
      "B01D15/",
      "B01D17/",
      "B01D19/",
      "B01D21/",
      "B01D24/",
      "B01D25/",
      "B01D27/",
      "B01D29/",
      "B01D3/",
      "B01D33/",
      "B01D35/",
      "B01D36/",
      "B01D37/",
      "B01D39/",
      "B01D41/",
      "B01D43/",
      "B01D45/",
      "B01D46/",
      "B01D47/",
      "B01D49/",
      "B01D50/",
      "B01D51/",
      "B01D52/",
      "B01D53/",
      "B01D57/",
      "B01D59/",
      "B01D61/",
      "B01D63/",
      "B01D65/",
      "B01D67/",
      "B01D69/",
      "B01D7/",
      "B01D71/",
      "B04C",
      "B05B",
      "B41J",
      "B41K",
      "B60S",
      "B61B",
      "B65G",
      "B66B",
      "B66C",
      "B66D",
      "B66F",
      "C10F",
      "C12L",
      "E02C",
      "F16G",
      "F17B",
      "F22B",
      "F22D",
      "F23B",
      "F23C",
      "F23D",
      "F23G",
      "F23H",
      "F23J",
      "F23K",
      "F23L",
      "F23M",
      "F23N",
      "F24B",
      "F24C",
      "F24D",
      "F24F",
      "F24H",
      "F24S",
      "F24V",
      "F25B",
      "F25C",
      "F25D",
      "F27B",
      "F28B",
      "F28C",
      "F28D",
      "F28F",
      "F28G",
      "G01G",
      "G03G",
      "G06K",
      "G06M",
      "G07B",
      "G07C",
      "G07D",
      "G07F",
      "G07G",
      "G09D",
      "G09G",
      "G10L",
      "G11B",
      "H05F"
    ]
  },
  {
    "naceCode": "28.3",
    "naceDivision": "28",
    "naceTitle": "Manufacture of agricultural and forestry machinery",
    "ipcPrefixes": [
      "A01B",
      "A01C",
      "A01D",
      "A01F",
      "A01G",
      "A01K",
      "A01M",
      "B27L"
    ]
  },
  {
    "naceCode": "28.4",
    "naceDivision": "28",
    "naceTitle": "Manufacture of metal forming machinery and machine tools",
    "ipcPrefixes": [
      "B21D",
      "B21F",
      "B21H",
      "B21J",
      "B21K",
      "B21L",
      "B23B",
      "B23C",
      "B23D",
      "B23G",
      "B23H",
      "B23K",
      "B23P",
      "B23Q",
      "B24B",
      "B24C",
      "B24D",
      "B25B",
      "B25C",
      "B25D",
      "B25F",
      "B25G",
      "B25H",
      "B25J",
      "B26B",
      "B26F",
      "B27B",
      "B27C",
      "B27F",
      "B27G",
      "B27J",
      "B28D",
      "B30B"
    ]
  },
  {
    "naceCode": "28.9",
    "naceDivision": "28",
    "naceTitle": "Manufacture of other special-purpose machinery",
    "ipcPrefixes": [
      "A21B",
      "A21C",
      "A22B",
      "A22C",
      "A23N",
      "A24C",
      "A41H",
      "A42C",
      "A43D",
      "B01D5/",
      "B01D8/",
      "B01D9/",
      "B01F",
      "B02B",
      "B02C",
      "B03B",
      "B03C",
      "B03D",
      "B05C",
      "B05D",
      "B06B",
      "B07B",
      "B07C",
      "B08B",
      "B21B",
      "B22C",
      "B26D",
      "B31B",
      "B31C",
      "B31D",
      "B31F",
      "B33Y",
      "B41B",
      "B41C",
      "B41D",
      "B41F",
      "B41G",
      "B41L",
      "B41N",
      "B42B",
      "B42C",
      "B44B",
      "B44C",
      "B65B",
      "B65C",
      "B65F",
      "B65F1/",
      "B65F5/",
      "B65F7/",
      "B65F9/",
      "B65H",
      "B67B",
      "B67C",
      "B68F",
      "C13C",
      "C13D",
      "C13G",
      "C13H",
      "C14B",
      "C23C",
      "D01B",
      "D01D",
      "D01G",
      "D01H",
      "D02G",
      "D02H",
      "D02J",
      "D03C",
      "D03D",
      "D03J",
      "D04B",
      "D04C",
      "D05B",
      "D05C",
      "D06B",
      "D06G",
      "D06H",
      "D21B",
      "D21D",
      "D21F",
      "D21G",
      "E01C",
      "E01D",
      "E01F1/",
      "E01F11/",
      "E01F3/",
      "E01F5/",
      "E01F7/",
      "E01F8/",
      "E01F9/",
      "E01H",
      "E02D",
      "E02F",
      "E05G",
      "E21B",
      "E21C",
      "E21D",
      "E21F",
      "F04F",
      "F15D",
      "F16N",
      "F16P",
      "F26B"
    ]
  },
  {
    "naceCode": "29.1",
    "naceDivision": "29",
    "naceTitle": "Manufacture of motor vehicles",
    "ipcPrefixes": [
      "B60B",
      "B60D",
      "B60G",
      "B60H",
      "B60J",
      "B60K",
      "B60L",
      "B60N",
      "B60P",
      "B60Q",
      "B60R",
      "B60T",
      "B62D",
      "F01L",
      "F02B",
      "F02D",
      "F02F",
      "F02M",
      "F02N",
      "F02P",
      "F16J",
      "G01P"
    ]
  },
  {
    "naceCode": "29.3",
    "naceDivision": "29",
    "naceTitle": "Manufacture of motor vehicle parts and accessories",
    "ipcPrefixes": [
      "B60W"
    ]
  },
  {
    "naceCode": "30",
    "naceDivision": "30",
    "naceTitle": "Manufacture of Other Transport Equipment",
    "ipcPrefixes": [
      "B60F",
      "B60V",
      "B61C",
      "B61D",
      "B61F",
      "B61G",
      "B61H",
      "B61J",
      "B61K",
      "B62C",
      "B62H",
      "B62J",
      "B62K",
      "B62L",
      "B62M",
      "B63B",
      "B63H",
      "B63J",
      "B64B",
      "B64C",
      "B64D",
      "B64F",
      "B64G",
      "B65F3/",
      "E01B",
      "F03H"
    ]
  },
  {
    "naceCode": "30.3",
    "naceDivision": "30",
    "naceTitle": "Manufacture of air and spacecraft and related machinery",
    "ipcPrefixes": [
      "B64U"
    ]
  },
  {
    "naceCode": "31",
    "naceDivision": "31",
    "naceTitle": "Manufacture of furniture",
    "ipcPrefixes": [
      "A47B",
      "A47C",
      "A47D",
      "A47F",
      "B43M"
    ]
  },
  {
    "naceCode": "32",
    "naceDivision": "32",
    "naceTitle": "Other manufacturing",
    "ipcPrefixes": [
      "A41G",
      "A42B",
      "A44C",
      "A45B",
      "A45C",
      "A45F",
      "A46B",
      "A46D",
      "A63B",
      "A63C",
      "A63D",
      "A63F",
      "A63G",
      "A63H",
      "A63J",
      "A63K",
      "B43K",
      "B43L",
      "B44D",
      "B62B",
      "B68G",
      "C06F",
      "D07B",
      "F16L",
      "F23Q",
      "G10B",
      "G10C",
      "G10D",
      "G10F",
      "G10G"
    ]
  },
  {
    "naceCode": "32.2",
    "naceDivision": "32",
    "naceTitle": "Manufacture of musical instruments",
    "ipcPrefixes": [
      "G10H"
    ]
  },
  {
    "naceCode": "32.5",
    "naceDivision": "32",
    "naceTitle": "Manufacture of medical and dental instruments and supplies",
    "ipcPrefixes": [
      "A61B",
      "A61C",
      "A61D",
      "A61F",
      "A61G",
      "A61H",
      "A61J",
      "A61L",
      "A61M",
      "A62B",
      "B01L",
      "B04B",
      "C12M",
      "G21G"
    ]
  },
  {
    "naceCode": "32.9",
    "naceDivision": "32",
    "naceTitle": "Manufacturing n.e.c.",
    "ipcPrefixes": [
      "B65D",
      "G03D",
      "G03F",
      "G09B",
      "G09F"
    ]
  },
  {
    "naceCode": "33.1",
    "naceDivision": "33",
    "naceTitle": "Repair and maintenance of fabricated metal products, machinery and equipment",
    "ipcPrefixes": [
      "B63C"
    ]
  },
  {
    "naceCode": "42.1",
    "naceDivision": "42",
    "naceTitle": "Construction of roads and railways",
    "ipcPrefixes": [
      "E01F13/",
      "E01F15/"
    ]
  },
  {
    "naceCode": "42.2",
    "naceDivision": "42",
    "naceTitle": "Construction of utility projects",
    "ipcPrefixes": [
      "E03B",
      "E03C"
    ]
  },
  {
    "naceCode": "42.9",
    "naceDivision": "42",
    "naceTitle": "Construction of other civil engineering projects",
    "ipcPrefixes": [
      "F24T"
    ]
  },
  {
    "naceCode": "43",
    "naceDivision": "43",
    "naceTitle": "Specialised construction activities",
    "ipcPrefixes": [
      "E03F",
      "E04B",
      "E04C",
      "E04D",
      "E04F",
      "E04G",
      "E04H"
    ]
  },
  {
    "naceCode": "62",
    "naceDivision": "62",
    "naceTitle": "Computer programming, consultancy and related activities",
    "ipcPrefixes": [
      "G06Q"
    ]
  },
  {
    "naceCode": "62.1",
    "naceDivision": "62",
    "naceTitle": "Computer programming activities",
    "ipcPrefixes": [
      "G16B",
      "G16C",
      "G16H",
      "G16Y",
      "G16Z"
    ]
  }
];

/**
 * 同论文 Table 1 & Table 2 记载的 NACE 2.0 历史归属增补（用于兼容仍使用 NACE Rev. 2.0 / UK SIC 2007 / NAF Rev. 2 的企业主档）。
 */
export const IPC_NACE20_COMPAT_SUPPLEMENTS: ReadonlyArray<{
  readonly nace20Code: string;
  readonly ipcPrefixes: ReadonlyArray<string>;
}> = [
  {
    "nace20Code": "27.5",
    "ipcPrefixes": [
      "A21B",
      "B01B",
      "E06C",
      "F24B",
      "F24C",
      "F24D",
      "F25C",
      "F25D",
      "H05B"
    ]
  },
  {
    "nace20Code": "42.9",
    "ipcPrefixes": [
      "E02B"
    ]
  },
  {
    "nace20Code": "43.2",
    "ipcPrefixes": [
      "F24T"
    ]
  },
  {
    "nace20Code": "28.2",
    "ipcPrefixes": [
      "B43M"
    ]
  },
  {
    "nace20Code": "30",
    "ipcPrefixes": [
      "B63C"
    ]
  },
  {
    "nace20Code": "20.1",
    "ipcPrefixes": [
      "C07G",
      "C10B",
      "C10C"
    ]
  },
  {
    "nace20Code": "25.2",
    "ipcPrefixes": [
      "F17B",
      "F22B"
    ]
  },
  {
    "nace20Code": "32.5",
    "ipcPrefixes": [
      "G01T"
    ]
  },
  {
    "nace20Code": "32",
    "ipcPrefixes": [
      "G10H"
    ]
  }
];

/**
 * ISIC Rev. 4 三位组 → NACE Rev. 2/2.1 三位组结构对应（仅列出 ISIC Rev. 4 与 NACE 编号不直接相同的制造业/工程组）。
 * 来源：UNSD / Eurostat ISIC Rev. 4 – NACE Rev. 2 官方结构对照。
 */
export const ISIC4_TO_NACE_GROUP_MAP: Readonly<Record<string, ReadonlyArray<string>>> = {
  '101': ['10'],
  '102': ['10'],
  '103': ['10'],
  '104': ['10'],
  '105': ['10.5', '10'],
  '106': ['10'],
  '107': ['10.8', '10'],
  '108': ['10'],
  '110': ['11'],
  '120': ['12'],
  '131': ['13'],
  '139': ['13'],
  '141': ['14'],
  '142': ['14'],
  '143': ['14'],
  '151': ['15'],
  '152': ['15'],
  '161': ['16'],
  '162': ['16'],
  '170': ['17'],
  '181': ['18.1'],
  '182': ['18.1'],
  '191': ['19.1', '19'],
  '192': ['19.2', '19'],
  '201': ['20.1'],
  '202': ['20.2', '20.3', '20.4', '20.5'],
  '203': ['20.6'],
  '210': ['21'],
  '221': ['22.1', '22'],
  '222': ['22.2', '22'],
  '231': ['23.1', '23'],
  '239': ['23.3', '23.4', '23.5', '23'],
  '241': ['24'],
  '242': ['24.4', '24'],
  '243': ['24'],
  '251': ['25.1', '25.2'],
  '252': ['25.3'],
  '259': ['25.4', '25.5', '25.6', '25.9'],
  '261': ['26.1'],
  '262': ['26.2'],
  '263': ['26.3'],
  '264': ['26.4'],
  '265': ['26.5'],
  '266': ['26.6'],
  '267': ['26.7'],
  '268': ['26.7'],
  '271': ['27.1'],
  '272': ['27.2'],
  '273': ['27.3'],
  '274': ['27.4'],
  '275': ['27.5'],
  '279': ['27.9'],
  '281': ['28.1', '28.2'],
  '282': ['28.3', '28.4', '28.9'],
  '291': ['29.1'],
  '292': ['29.1'],
  '293': ['29.3', '29.1'],
  '301': ['30'],
  '302': ['30'],
  '303': ['30.3', '30'],
  '304': ['30'],
  '309': ['30'],
  '310': ['31'],
  '321': ['32'],
  '322': ['32.2', '32'],
  '323': ['32'],
  '324': ['32'],
  '325': ['32.5'],
  '329': ['32.9', '32'],
  '331': ['33.1'],
  '421': ['42.1'],
  '422': ['42.2'],
  '429': ['42.9'],
  '431': ['43'],
  '432': ['43.2', '43'],
  '433': ['43'],
  '439': ['43'],
  '620': ['62.1', '62'],
};

/**
 * 明确无制造/技术专利对应的纯消费服务与金融人力 NACE 大类（用于官方行业码冲突判定；
 * 批发 46、零售 47、总部管理 70、工程咨询 71、研发 72 等可能由制造集团/贸易实体持有专利，不列入硬冲突）。
 */
export const NON_PATENTING_SERVICE_NACE_DIVISIONS: ReadonlySet<string> = new Set([
  '49', // Land transport and transport via pipelines
  '55', // Accommodation
  '56', // Food and beverage service activities
  '64', // Financial service activities
  '65', // Insurance, reinsurance and pension funding
  '66', // Activities auxiliary to financial services and insurance
  '68', // Real estate activities
  '69', // Legal and accounting activities
  '78', // Employment activities
  '79', // Travel agency, tour operator
  '85', // Education
  '86', // Human health activities
  '87', // Residential care activities
  '88', // Social work activities
  '90', // Creative, arts and entertainment
  '91', // Libraries, archives, museums
  '92', // Gambling and betting
  '93', // Sports activities and amusement
  '94', // Activities of membership organisations
  '96', // Other personal service activities
]);

const NACE_TO_IPC_MAP: ReadonlyMap<string, ReadonlySet<string>> = (() => {
  const map = new Map<string, Set<string>>();
  const add = (key: string, prefixes: ReadonlyArray<string>) => {
    let set = map.get(key);
    if (!set) {
      set = new Set<string>();
      map.set(key, set);
    }
    for (const p of prefixes) set.add(p);
  };
  for (const rec of IPC_NACE21_CONCORDANCE_RECORDS) {
    add(rec.naceCode, rec.ipcPrefixes);
    // 同二位大类汇总（仅当公司只提供 2 位大类码时使用）
    add(`DIV:${rec.naceDivision}`, rec.ipcPrefixes);
  }
  for (const sup of IPC_NACE20_COMPAT_SUPPLEMENTS) {
    add(sup.nace20Code, sup.ipcPrefixes);
    add(`DIV:${sup.nace20Code.slice(0, 2)}`, sup.ipcPrefixes);
  }
  return map;
})();

/**
 * 对同一小类内分拆到不同 NACE 的大组例外表（来源同论文 §5.1 / §5.2 / §5.9）：
 * 若专利码为具体大组（如 A61K8/34），优先命中更具体的大组前缀（A61K8/ -> 20.4），
 * 不应再同时算作另一行业（如 21 制药 A61K）。
 */
const SUBCLASS_SPECIFIC_GROUP_EXCLUSIONS: Readonly<Record<string, ReadonlyArray<string>>> = {
  A61K: ['A61K8/'],
  A23L: ['A23L2/'],
  B65F: ['B65F3/'],
  E01F: ['E01F13/', 'E01F15/'],
  B01D: ['B01D5/', 'B01D8/', 'B01D9/'],
};

export interface NormalizedIndustryCodeResult {
  readonly raw: string;
  readonly scheme: 'isic4' | 'nace' | 'unknown';
  /** 解析出的 NACE 三位或二位查询键（如 ['28.1'] 或 ['28.3','28.4','28.9']） */
  readonly naceKeys: string[];
  readonly division: string | null;
}

/**
 * 将企业行业分类码（NACE Rev.2 / 2.1、ISIC Rev.4、UK SIC 2007、NAF Rev.2、WZ 2008）归一化为 NACE 查询键。
 */
export function normalizeOfficialIndustryCode(rawCode: string): NormalizedIndustryCodeResult {
  const trimmed = rawCode.trim();
  if (!trimmed) {
    return { raw: rawCode, scheme: 'unknown', naceKeys: [], division: null };
  }

  // 1. 显式 ISIC Rev.4 格式（如 isic-2813, ISIC 2825, ISIC:2651）
  const isicMatch = /^isic[-:\s_]*([0-9]{2,4})$/iu.exec(trimmed);
  if (isicMatch) {
    const digits = isicMatch[1]!;
    const div = digits.slice(0, 2);
    if (digits.length >= 3) {
      const grp3 = digits.slice(0, 3);
      // 特殊 4 位精准映射（ISIC 282 含农机 2821、机床 2822、冶金 2823、矿建 2824、食品饮料包装 2825、纺织 2826、其他专用 2829）
      if (digits === '2821') return { raw: rawCode, scheme: 'isic4', naceKeys: ['28.3'], division: '28' };
      if (digits === '2822') return { raw: rawCode, scheme: 'isic4', naceKeys: ['28.4'], division: '28' };
      if (digits === '2823' || digits === '2824' || digits === '2825' || digits === '2826' || digits === '2829') {
        return { raw: rawCode, scheme: 'isic4', naceKeys: ['28.9'], division: '28' };
      }
      if (digits === '2811' || digits === '2812' || digits === '2813' || digits === '2814') {
        return { raw: rawCode, scheme: 'isic4', naceKeys: ['28.1'], division: '28' };
      }
      if (digits === '2815' || digits === '2816' || digits === '2817' || digits === '2818' || digits === '2819') {
        return { raw: rawCode, scheme: 'isic4', naceKeys: ['28.2'], division: '28' };
      }
      if (digits === '2021') return { raw: rawCode, scheme: 'isic4', naceKeys: ['20.2'], division: '20' };
      if (digits === '2022') return { raw: rawCode, scheme: 'isic4', naceKeys: ['20.3'], division: '20' };
      if (digits === '2023') return { raw: rawCode, scheme: 'isic4', naceKeys: ['20.4'], division: '20' };
      if (digits === '2029') return { raw: rawCode, scheme: 'isic4', naceKeys: ['20.5'], division: '20' };
      if (digits === '2591') return { raw: rawCode, scheme: 'isic4', naceKeys: ['25.4'], division: '25' };
      if (digits === '2592') return { raw: rawCode, scheme: 'isic4', naceKeys: ['25.5'], division: '25' };
      if (digits === '2593') return { raw: rawCode, scheme: 'isic4', naceKeys: ['25.6'], division: '25' };
      if (digits === '2599') return { raw: rawCode, scheme: 'isic4', naceKeys: ['25.9'], division: '25' };
      if (digits === '2511') return { raw: rawCode, scheme: 'isic4', naceKeys: ['25.1'], division: '25' };
      if (digits === '2512' || digits === '2513') return { raw: rawCode, scheme: 'isic4', naceKeys: ['25.2'], division: '25' };

      const mapped = ISIC4_TO_NACE_GROUP_MAP[grp3];
      if (mapped) {
        return { raw: rawCode, scheme: 'isic4', naceKeys: [...mapped], division: div };
      }
      return { raw: rawCode, scheme: 'isic4', naceKeys: [`${div}.${digits[2]}`], division: div };
    }
    return { raw: rawCode, scheme: 'isic4', naceKeys: [div], division: div };
  }

  // 2. NACE Rev.2 / 2.1、NAF Rev.2 / APE、UK SIC 2007、德国 WZ 2008、意 ATECO / 荷 SBI / 西 CNAE（允许前缀及段字母 C）
  const strippedPrefix = trimmed.replace(
    /^(?:nace|naf|ape|uk-?sic|sic|wz|ateco|sbi|cnae)[-:\s_.]*/iu,
    '',
  );
  const naceMatch = /^[A-U]?(\d{2})(?:\.(\d)(?:(\d)(?:\.\d{1,2})?)?|(\d)(\d)?(\d)?)?\s*[A-Z]?$/iu.exec(
    strippedPrefix,
  );
  if (!naceMatch) {
    return { raw: rawCode, scheme: 'unknown', naceKeys: [], division: null };
  }
  const div = naceMatch[1]!;
  // 排除 UK SIC 休眠占位码 99999 / 74990
  const digitsOnly = strippedPrefix.replace(/[^0-9]/gu, '');
  if (digitsOnly === '99999' || digitsOnly === '74990') {
    return { raw: rawCode, scheme: 'unknown', naceKeys: [], division: null };
  }
  const thirdDigit = naceMatch[2] ?? naceMatch[4] ?? null;
  if (thirdDigit) {
    return {
      raw: rawCode,
      scheme: 'nace',
      naceKeys: [`${div}.${thirdDigit}`],
      division: div,
    };
  }
  return { raw: rawCode, scheme: 'nace', naceKeys: [div], division: div };
}

/**
 * 依据官方 IPC–NACE 对照表，将企业行业码列表展开为允许的 IPC/CPC 前缀集合。
 */
export function lookupOfficialIpcPrefixesForIndustryCodes(
  industryCodes: ReadonlyArray<string>,
): {
  readonly recognizedCodes: string[];
  readonly ipcPrefixes: Set<string>;
  readonly nonPatentingServiceOnly: boolean;
} {
  const recognizedCodes: string[] = [];
  const ipcPrefixes = new Set<string>();
  let hasNonServiceCode = false;
  let hasNonPatentingService = false;

  for (const raw of industryCodes) {
    const norm = normalizeOfficialIndustryCode(raw);
    if (norm.scheme === 'unknown' || norm.naceKeys.length === 0 || !norm.division) continue;
    recognizedCodes.push(norm.naceKeys.join(','));

    if (NON_PATENTING_SERVICE_NACE_DIVISIONS.has(norm.division)) {
      hasNonPatentingService = true;
      continue;
    }
    hasNonServiceCode = true;

    for (const key of norm.naceKeys) {
      if (key.includes('.')) {
        // 3 位组优先匹配本组精确条目 + 所属二位大类的通用级条目（如 22.2 -> 22.2 + 22）
        const grpSet = NACE_TO_IPC_MAP.get(key);
        if (grpSet) {
          for (const p of grpSet) ipcPrefixes.add(p);
        }
        const divDirect = NACE_TO_IPC_MAP.get(norm.division);
        if (divDirect) {
          for (const p of divDirect) ipcPrefixes.add(p);
        }
        // 若该 3 位组在 Annex 1 中无细分条目且二位大类无直接条目，回退整个二位大类并集（如 14.1 -> DIV:14）
        if (!grpSet && !divDirect) {
          const divUnion = NACE_TO_IPC_MAP.get(`DIV:${norm.division}`);
          if (divUnion) {
            for (const p of divUnion) ipcPrefixes.add(p);
          }
        }
      } else {
        // 公司仅给出 2 位大类（如 28、27、21）→ 取该大类全部官方映射 IPC 并集
        const divUnion = NACE_TO_IPC_MAP.get(`DIV:${key}`);
        if (divUnion) {
          for (const p of divUnion) ipcPrefixes.add(p);
        }
      }
    }
  }

  return {
    recognizedCodes,
    ipcPrefixes,
    nonPatentingServiceOnly: hasNonPatentingService && !hasNonServiceCode && ipcPrefixes.size === 0,
  };
}

/**
 * 判定单条专利 IPC/CPC 编码（4 位小类或完整大组如 B65B21/00、A61K8/34）是否命中给定的官方 IPC 前缀集合，
 * 严格遵循论文 §5 的大组拆分排他规则（如 A61K8/ 属于 20.4 洗护化妆，不属于 21 制药）。
 */
export function matchesOfficialIpcPrefixSet(
  rawPatentCode: string,
  allowedPrefixes: ReadonlySet<string>,
): boolean {
  const clean = rawPatentCode.replace(/\s+/gu, '').toUpperCase();
  if (clean.length < 4 || clean.startsWith('Y')) return false;
  const subclass = clean.slice(0, 4);

  // 1. 优先检查带大组斜杠的精确前缀（如 A61K8/, A23L2/, B65F3/, E01F13/）
  const specificGroupPrefixes = SUBCLASS_SPECIFIC_GROUP_EXCLUSIONS[subclass];
  if (specificGroupPrefixes && clean.includes('/')) {
    for (const sp of specificGroupPrefixes) {
      if (clean.startsWith(sp)) {
        return allowedPrefixes.has(sp);
      }
    }
  }

  // 2. 匹配 4 位小类前缀
  if (allowedPrefixes.has(subclass)) {
    return true;
  }

  // 3. 若允许集合含同小类下的具体大组（如 20.4 允许 A61K8/），检查完整编码是否命中该大组
  if (clean.includes('/')) {
    for (const p of allowedPrefixes) {
      if (p.endsWith('/') && clean.startsWith(p)) {
        return true;
      }
    }
  }

  return false;
}
