# E2E fixtures（`e2e/fixtures/`）

| 文件 | 内容 | 用途 |
|---|---|---|
| `sales.csv` | 8 行虚构订单（north/south/east/west × widget/gadget/sprocket） | 上传/解析、RAG 引用断言 |
| `products.xlsx` | 同样 8 行 | xlsx 解析 |
| `brief.docx` | 2 段英文备忘（widget 合计 265.45、order 1008 退货） | docx 解析、引用断言 |
| `report.pdf` | 1 页英文（同上数字） | pdf 解析 |
| `chart.png` | 16×16 RGB 渐变 | 图片上传/OCR 链路冒烟 |
| `seed.sql` | `e2e_orders` 表 + 同样 8 行，只读建议 grant 在注释里 | SQL Editor/只读查询 |

来源：全部由 `generate.py` 生成（python 标准库 + openpyxl），**无任何真实业务数据**。
固定断言值：`widget north 合计 265.45`、`3 笔订单（1001/1003/1008）`——mock LLM（`docs/quality/mock-llm.md`）
与评测集引用同一组数字，跨层一致。

重新生成：`python3 e2e/fixtures/generate.py`。
