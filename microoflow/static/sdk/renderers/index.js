import { DataViewRenderer } from "./data_view.js";
import { HtmlRenderer } from "./html.js";
import { MarkdownRenderer } from "./markdown.js";
import { CsvRenderer } from "./raw_csv.js";
import { DictRenderer } from "./raw_dict.js";
import { JsonRenderer } from "./raw_json.js";
import { ListRenderer } from "./raw_list.js";
import { TableRenderer } from "./table.js";

const RENDERERS = {
  markdown: new MarkdownRenderer(),
  html: new HtmlRenderer(),
  csv: new CsvRenderer(),
  json: new JsonRenderer(),
  dict: new DictRenderer(),
  list: new ListRenderer(),
  table: new TableRenderer(),
  data: new DataViewRenderer(),
};

export {
  CsvRenderer,
  DataViewRenderer,
  DictRenderer,
  HtmlRenderer,
  JsonRenderer,
  ListRenderer,
  MarkdownRenderer,
  TableRenderer,
};

export function getRenderer(kind) {
  return RENDERERS[kind] || RENDERERS.data;
}

