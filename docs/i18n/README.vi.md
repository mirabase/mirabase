<p align="center"><a href="https://github.com/mirabase/mirabase/blob/main/docs/assets/films/mirabase.mp4"><img src="../assets/films/mirabase.gif" alt="Mirabase: Ngữ cảnh tốt hơn, AI thông minh hơn. Nhiều agent. Một ký ức." width="820"></a></p>

**Mirabase là hệ thống ngữ cảnh mã nguồn mở cho các agent AI: mọi thứ bạn cần để cấp ngữ cảnh tốt hơn cho agent của mình.** Context Compiler (trình biên dịch ngữ cảnh) của Mirabase biến các tệp có quản lý phiên bản, kiến thức có thể tìm kiếm và ký ức dài hạn thành một gói ngữ cảnh duy nhất có trích dẫn cho mỗi nhiệm vụ, trong ngân sách token cho trước và nhất quán trên toàn mạng lưới agent của bạn. Claude Code, Codex, Cursor và mọi máy khách MCP khác cùng chia sẻ một Space, còn các ứng dụng truy cập Space đó qua REST API hoặc SDK TypeScript, Python và Go, mỗi bên có quyền riêng. Mirabase dùng giấy phép Apache-2.0: bạn có thể tự lưu trữ, hoặc dùng [Mirabase Cloud](https://mirabase.io), dịch vụ chạy cùng engine và API.

- **Dành cho ai:** Những người muốn các agent lập trình (Claude Code, Codex, Cursor) chia sẻ tệp dự án và ký ức giữa các phiên làm việc, và các nhà phát triển xây dựng agent hoặc sản phẩm trò chuyện cần tệp, tìm kiếm và ký ức sau một API duy nhất.
- **Thay thế điều gì:** Một kho tệp riêng, một chỉ mục tìm kiếm vector riêng và một kho ký ức riêng mà một nhóm lẽ ra phải tự vận hành và giữ đồng bộ, cùng những ghi chú riêng lẻ mà mỗi agent tự giữ.
- **Bắt đầu:** Chạy `npx @mirabase/mcp install` để kết nối Claude Code, Cursor và các máy khách MCP khác với Mirabase Cloud (cần Node.js 22 trở lên và một tài khoản Mirabase Cloud). Nếu trình cài đặt liệt kê Codex, hãy bỏ chọn nó và chạy `codex mcp add mirabase --url https://api.mirabase.io/mcp` thay vào đó. Để chạy cục bộ bằng Docker, xem [Chạy trong một container duy nhất](#chạy-trong-một-container-duy-nhất).

Claude Code đổi ngày phát hành trong `launch.md` từ thứ Sáu sang thứ Hai. Khi Mirabase đã lập chỉ mục thay đổi đó, hãy hỏi Codex trong một cuộc trò chuyện mới xem khi nào phát hành. Codex có thể trả lời **thứ Hai** và trích dẫn đúng phiên bản tệp, dù không hề thấy cuộc trò chuyện trước. [Thử màn bàn giao này với Docker Compose](../mcp.md#pick-up-the-starter-demo).

**Ít hơn 82% token đầu vào, đạt 96% độ chính xác của ngữ cảnh đầy đủ.** Trên 1,540 câu hỏi [LoCoMo](#kết-quả-benchmark) không đối kháng, với Claude Haiku trả lời, các gói ngữ cảnh của Mirabase dùng ít hơn 82% token đầu vào cho mỗi câu hỏi (5,510 thay vì 31,299) và giữ được 96% độ chính xác của ngữ cảnh đầy đủ (82.92% so với 86.10%). Trên một tập dự án tổng hợp được giữ riêng để kiểm tra, các gói ngữ cảnh của Mirabase trả lời đúng cả 22/22 câu hỏi với tổng cộng 8,829 token, trong khi tìm kiếm 20 đoạn trích hàng đầu trả lời đúng 18/22 với 18,856 token. Trong khung đánh giá EverOS, trên 1,540 câu hỏi LoCoMo với cùng một mô hình trả lời cho mọi hệ thống (gpt-4.1-mini), Mirabase đạt 82.21%, cao hơn mức 80.76% của MemOS và 64.20% của Mem0 mà bài báo EverMemOS công bố (arXiv 2601.02163, Bảng 1).

[Chạy cục bộ](#chạy-trong-một-container-duy-nhất) · [Kết nối một agent](#kết-nối-agent-hoặc-mã-của-bạn) · [Tự lưu trữ Mirabase](#triển-khai) · [Xem kết quả benchmark](../benchmarks.md)

[Mở một issue](https://github.com/mirabase/mirabase/issues/new/choose) khi có điều gì bị hỏng, còn thiếu hoặc chưa rõ. Bất kỳ ai có tài khoản GitHub cũng được chào đón, kể cả khi chưa có bản sửa.

<p align="center"><img alt="Đồ thị ký ức trong bảng điều khiển của Mirabase: toàn bộ bản đồ, rồi con trỏ di chuyển tới ký ức 'The Tern launch is on March 18.' và ba tệp nguồn của nó sáng lên, khung nhìn phóng to quanh ký ức đó, thẻ của nó mở ra liệt kê các nguồn ấy, rồi khung nhìn thu nhỏ trở lại toàn bộ bản đồ." src="../assets/films/console-graph.gif" width="820"></p>
<p align="center"><sub><strong>Truy vết ký ức của một agent về tận nguồn của nó.</strong> Chọn một ký ức trong đồ thị tương tác của bảng điều khiển (<code>mirabase web</code>) để xem các tệp hỗ trợ nó; mỗi ký ức được trích xuất đều trích dẫn phiên bản và câu nguồn của mình.</sub></p>

<!-- badges:start -->
<p align="center">
  <a href="https://github.com/mirabase/mirabase/releases/latest"><img src="https://img.shields.io/github/v/release/mirabase/mirabase" alt="Bản phát hành mới nhất"></a>
  <a href="https://github.com/mirabase/mirabase/actions/workflows/ci.yml"><img src="https://github.com/mirabase/mirabase/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI · main"></a>
  <a href="https://github.com/mirabase/mirabase/actions/workflows/codeql.yml"><img src="https://github.com/mirabase/mirabase/actions/workflows/codeql.yml/badge.svg?branch=main" alt="CodeQL · main"></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/mirabase/mirabase"><img src="https://api.scorecard.dev/projects/github.com/mirabase/mirabase/badge" alt="OpenSSF Scorecard"></a>
  <a href="https://github.com/mirabase/mirabase/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="Apache-2.0"></a>
  <a href="https://github.com/mirabase/mirabase"><img src="https://img.shields.io/github/stars/mirabase/mirabase" alt="Sao GitHub"></a>
</p>

<details><summary>Các gói, tích hợp, xác minh bản phát hành và cộng đồng</summary>

<p align="center">
  <strong>CLI, SDK và API</strong><br>
  <a href="https://www.npmjs.com/package/@mirabase/cli"><img src="https://img.shields.io/npm/v/@mirabase/cli?label=npm%20CLI" alt="npm @mirabase/cli"></a>
  <a href="https://github.com/mirabase/homebrew-tap"><img src="https://img.shields.io/badge/Homebrew-CLI-FBB040.svg" alt="Homebrew mirabase/tap/mirabase"></a>
  <a href="https://www.npmjs.com/package/@mirabase/sdk"><img src="https://img.shields.io/npm/v/@mirabase/sdk?label=npm%20SDK" alt="npm @mirabase/sdk"></a>
  <a href="https://pypi.org/project/mirabase/"><img src="https://img.shields.io/pypi/v/mirabase?label=PyPI%20SDK" alt="PyPI mirabase"></a>
  <a href="https://pkg.go.dev/github.com/mirabase/mirabase/sdk-go"><img src="https://pkg.go.dev/badge/github.com/mirabase/mirabase/sdk-go.svg" alt="SDK Go của Mirabase"></a>
  <a href="https://github.com/mirabase/mirabase/blob/main/schema/tsp-output/developer/openapi.public.yaml"><img src="https://img.shields.io/badge/OpenAPI-3.1-6BA539.svg" alt="OpenAPI 3.1"></a>
</p>

<p align="center">
  <strong>Lượt tải gói và lượt kéo image</strong><br>
  <a href="https://www.npmjs.com/package/@mirabase/cli"><img src="https://img.shields.io/npm/dm/@mirabase/cli?label=npm%20CLI" alt="Lượt tải npm @mirabase/cli mỗi tháng"></a>
  <a href="https://www.npmjs.com/package/@mirabase/sdk"><img src="https://img.shields.io/npm/dm/@mirabase/sdk?label=npm%20SDK" alt="Lượt tải npm @mirabase/sdk mỗi tháng"></a>
  <a href="https://pypi.org/project/mirabase/"><img src="https://img.shields.io/pypi/dm/mirabase?label=PyPI%20SDK" alt="Lượt tải PyPI mirabase mỗi tháng"></a>
  <a href="https://github.com/mirabase/mirabase/releases"><img src="https://img.shields.io/github/downloads/mirabase/mirabase/total?label=GitHub%20releases" alt="Lượt tải tệp đính kèm bản phát hành GitHub"></a>
  <a href="https://hub.docker.com/r/mirabase/mirabase-engine"><img src="https://img.shields.io/docker/pulls/mirabase/mirabase-engine?label=Docker%20Hub" alt="Lượt kéo Docker Hub · mirabase/mirabase-engine"></a>
</p>

<p align="center">
  <strong>Triển khai và xác minh bản phát hành</strong><br>
  <a href="https://github.com/mirabase/mirabase/pkgs/container/mirabase-engine"><img src="https://img.shields.io/badge/GHCR-engine-2563EB.svg" alt="Image engine của Mirabase"></a>
  <a href="https://github.com/mirabase/mirabase/pkgs/container/charts%2Fmirabase"><img src="https://img.shields.io/badge/Helm-OCI%20chart-0F1689.svg" alt="Chart Helm của Mirabase"></a>
  <a href="https://github.com/mirabase/mirabase/blob/main/docs/self-hosting.md#verify-a-release"><img src="https://img.shields.io/badge/Sigstore-verify-246BCE.svg" alt="Xác minh chữ ký bản phát hành"></a>
  <a href="https://www.npmjs.com/package/@mirabase/migrate"><img src="https://img.shields.io/npm/v/@mirabase/migrate?label=npm%20migrate" alt="npm @mirabase/migrate"></a>
</p>

<p align="center">
  <strong>Tích hợp TypeScript trên npm</strong><br>
  <a href="https://www.npmjs.com/package/@mirabase/langchain"><img src="https://img.shields.io/npm/v/@mirabase/langchain?label=LangChain" alt="npm @mirabase/langchain"></a>
  <a href="https://www.npmjs.com/package/@mirabase/langgraph"><img src="https://img.shields.io/npm/v/@mirabase/langgraph?label=LangGraph" alt="npm @mirabase/langgraph"></a>
  <a href="https://www.npmjs.com/package/@mirabase/mastra"><img src="https://img.shields.io/npm/v/@mirabase/mastra?label=Mastra" alt="npm @mirabase/mastra"></a>
  <a href="https://www.npmjs.com/package/@mirabase/openai-agents"><img src="https://img.shields.io/npm/v/@mirabase/openai-agents?label=OpenAI%20Agents" alt="npm @mirabase/openai-agents"></a>
  <a href="https://www.npmjs.com/package/@mirabase/vercel-ai"><img src="https://img.shields.io/npm/v/@mirabase/vercel-ai?label=Vercel%20AI%20SDK" alt="npm @mirabase/vercel-ai"></a>
</p>

<p align="center">
  <strong>Tích hợp Python trên PyPI</strong><br>
  <a href="https://pypi.org/project/mirabase-langchain/"><img src="https://img.shields.io/pypi/v/mirabase-langchain?label=LangChain" alt="PyPI mirabase-langchain"></a>
  <a href="https://pypi.org/project/mirabase-langgraph/"><img src="https://img.shields.io/pypi/v/mirabase-langgraph?label=LangGraph" alt="PyPI mirabase-langgraph"></a>
  <a href="https://pypi.org/project/mirabase-crewai/"><img src="https://img.shields.io/pypi/v/mirabase-crewai?label=CrewAI" alt="PyPI mirabase-crewai"></a>
  <a href="https://pypi.org/project/mirabase-llamaindex/"><img src="https://img.shields.io/pypi/v/mirabase-llamaindex?label=LlamaIndex" alt="PyPI mirabase-llamaindex"></a>
  <a href="https://pypi.org/project/mirabase-openai-agents/"><img src="https://img.shields.io/pypi/v/mirabase-openai-agents?label=OpenAI%20Agents" alt="PyPI mirabase-openai-agents"></a>
</p>

<p align="center">
  <strong>Máy chủ MCP và công cụ cho agent</strong><br>
  <a href="https://www.npmjs.com/package/@mirabase/mcp"><img src="https://img.shields.io/npm/v/@mirabase/mcp?label=npm%20MCP" alt="npm @mirabase/mcp"></a>
  <a href="https://github.com/mirabase/mirabase/blob/main/server.json"><img src="https://img.shields.io/badge/MCP-server.json-30363D.svg" alt="Máy chủ MCP của Mirabase"></a>
  <a href="https://github.com/mirabase/skills"><img src="https://img.shields.io/badge/agent%20skills-mirabase%2Fskills-111111.svg" alt="Kỹ năng cho agent: mirabase/skills"></a>
  <a href="https://glama.ai/mcp/servers/mirabase/mirabase"><img src="https://glama.ai/mcp/servers/mirabase/mirabase/badges/score.svg" alt="Máy chủ MCP của Mirabase – điểm chất lượng và bảo trì trên Glama"></a>
  <a href="https://mcptry.com/servers/io.github.mirabase/mirabase"><img src="https://mcptry.com/badge/io.github.mirabase/mirabase" alt="mcptry"></a>
  <a href="https://www.tensorblock.co/mcp/servers/github-mirabase-mirabase-9d96dd51"><img src="https://mcp-index.tensorblock.co/v1/servers/github-mirabase-mirabase-9d96dd51/badge.svg" alt="Chỉ mục MCP của TensorBlock"></a>
</p>

<p align="center">
  <strong>Kết nối tới Mirabase Cloud</strong><br>
  <a href="https://cursor.com/en/install-mcp?name=mirabase&amp;config=eyJ1cmwiOiJodHRwczovL2FwaS5taXJhYmFzZS5pby9tY3AifQ=="><img src="https://cursor.com/deeplink/mcp-install-dark.svg" alt="Thêm Mirabase vào Cursor"></a>
  <a href="https://insiders.vscode.dev/redirect/mcp/install?name=mirabase&amp;config=%7B%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A//api.mirabase.io/mcp%22%7D"><img src="https://img.shields.io/badge/VS_Code-Install_MCP_server-0098FF?logo=visualstudiocode&amp;logoColor=white" alt="Cài Mirabase vào VS Code"></a>
</p>

<p align="center">
  <strong>Build và đóng góp</strong><br>
  <a href="https://github.com/mirabase/mirabase/actions/workflows/image-cold-build.yml"><img src="https://github.com/mirabase/mirabase/actions/workflows/image-cold-build.yml/badge.svg?branch=main" alt="Build image từ đầu · main"></a>
  <a href="https://github.com/mirabase/mirabase/actions/workflows/helm-kind.yml"><img src="https://github.com/mirabase/mirabase/actions/workflows/helm-kind.yml/badge.svg?branch=main" alt="Chart Helm trên kind · main"></a>
  <a href="https://github.com/mirabase/mirabase/actions/workflows/homebrew-verify.yml"><img src="https://github.com/mirabase/mirabase/actions/workflows/homebrew-verify.yml/badge.svg?branch=main" alt="Homebrew · main"></a>
  <a href="https://github.com/mirabase/mirabase/actions/workflows/dco.yml"><img src="https://github.com/mirabase/mirabase/actions/workflows/dco.yml/badge.svg?event=pull_request" alt="DCO · pull request"></a>
  <a href="https://github.com/mirabase/mirabase/blob/main/CONTRIBUTING.md#commits"><img src="https://img.shields.io/badge/DCO-git%20commit%20--s-238636.svg" alt="Developer Certificate of Origin · git commit -s"></a>
</p>

<p align="center">
  <strong>Cộng đồng</strong><br>
  <a href="https://github.com/mirabase/mirabase/graphs/contributors"><img src="https://img.shields.io/github/contributors/mirabase/mirabase" alt="Người đóng góp"></a>
  <a href="https://github.com/mirabase/mirabase/forks"><img src="https://img.shields.io/github/forks/mirabase/mirabase" alt="Lượt fork GitHub"></a>
  <a href="https://github.com/mirabase/mirabase/issues"><img src="https://img.shields.io/github/issues/mirabase/mirabase" alt="Issue GitHub"></a>
  <a href="https://github.com/mirabase/mirabase/pulls"><img src="https://img.shields.io/github/issues-pr/mirabase/mirabase" alt="Pull request GitHub"></a>
  <a href="https://github.com/mirabase/mirabase/discussions"><img src="https://img.shields.io/github/discussions/mirabase/mirabase" alt="Thảo luận"></a>
  <a href="https://news.ycombinator.com/item?id=50849359"><img src="https://img.shields.io/badge/Hacker%20News-discuss-FF6600?logo=ycombinator&amp;logoColor=white" alt="Thảo luận trên Hacker News"></a>
  <a href="https://deepwiki.com/mirabase/mirabase"><img src="https://deepwiki.com/badge.svg" alt="Hỏi DeepWiki"></a>
</p>

</details>
<!-- badges:end -->

<p align="center"><a href="../../README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.es.md">Español</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.de.md">Deutsch</a> · <a href="README.fr.md">Français</a> · <a href="README.vi.md">Tiếng Việt</a></p>

<p align="center"><a href="https://mirabase.io">Trang web</a> · <a href="https://mirabase.io/developers">Tài liệu</a> · <a href="https://mirabase.io/compare">So sánh</a> · <a href="https://mirabase.io/pricing">Giá</a> · <a href="https://mirabase.io/roadmap">Lộ trình</a> · <a href="https://mirabase.io/roadmap/overview">Tổng quan kỹ thuật</a></p>

## Mirabase là gì?

Mirabase là hệ thống ngữ cảnh mã nguồn mở cho các agent AI, dùng giấy phép Apache-2.0: một engine duy nhất duy trì hệ thống tệp có quản lý phiên bản, cơ sở kiến thức và ký ức dài hạn trên cùng một dữ liệu, và Context Compiler của nó trả về một gói ngữ cảnh có trích dẫn cho mỗi nhiệm vụ trong ngân sách token cho trước. Bạn có thể tự lưu trữ, hoặc dùng Mirabase Cloud, dịch vụ được lưu trữ tại [mirabase.io](https://mirabase.io) chạy cùng engine và API. [Câu trả lời đầy đủ](https://mirabase.io/what-is-mirabase) · [Tài liệu](https://mirabase.io/developers) · [So sánh](https://mirabase.io/compare) · [Giá](https://mirabase.io/pricing) · [Câu hỏi thường gặp](#câu-hỏi-thường-gặp)

**Các agent giữ đồng bộ với nhau thế nào khi một tệp thay đổi?** Giả sử nhóm của bạn đổi ngày phát hành trong `launch.md` từ thứ Sáu sang thứ Hai. Agent tiếp theo tìm thấy thứ Hai trong phiên bản hiện tại, kiểm tra diff và gọi `POST /v2/retrieval/context` để lấy các đoạn trích có trích dẫn trong ngân sách token. Khi đã kết nối một mô hình ngôn ngữ, Mirabase trích xuất ký ức ở chế độ nền, mỗi ký ức gắn với phiên bản và câu nguồn, và cập nhật chúng khi tệp thay đổi.

**Một lớp ngữ cảnh duy nhất, gắn với nguồn.** Mirabase xây dựng tệp, kiến thức và ký ức trên cùng một dữ liệu, và khi đã kết nối mô hình ngôn ngữ, ký ức được cập nhật ở chế độ nền sau khi tệp thay đổi, nhờ đó Claude Code, Codex và mọi máy khách MCP khác cùng đọc và ghi trên một Space. Khi bạn chuyển agent hoặc bàn giao công việc, agent tiếp theo bắt đầu từ cùng tệp, kiến thức và ký ức đó. Không có lớp này, tệp, chỉ mục tìm kiếm, kho ký ức và ghi chú của từng agent bị giữ tách rời: khi một tệp nguồn thay đổi, những ký ức được tạo từ nó không được cập nhật, và các agent trong cùng mạng lưới hành động dựa trên những sự kiện khác nhau.

- **Hệ thống tệp.** Mỗi thay đổi tạo ra một phiên bản bất biến mà agent có thể so sánh diff và hoàn nguyên, trên main hoặc trên một nhánh; tệp và cuộc trò chuyện đến qua REST hoặc MCP.
- **Cơ sở kiến thức.** Văn bản ghi vào main có thể tìm kiếm theo từ ngay ở yêu cầu tiếp theo; sau đó các worker phân tích và lập chỉ mục mọi phiên bản tệp, kể cả bảng, phục vụ tìm kiếm toàn văn và tìm kiếm ngữ nghĩa.
- **Ký ức dài hạn.** Mỗi ký ức trích xuất từ tệp và cuộc trò chuyện đều trích dẫn phiên bản và câu nguồn của mình và đi theo tệp khi tệp thay đổi; các sự kiện đã bị thay thế vẫn nằm trong lịch sử. Ký ức bạn tự ghi trực tiếp cũng có thể mang theo nguồn.
- **Context Compiler.** Một lần gọi trả về các đoạn trích và ký ức có trích dẫn mà một nhiệm vụ cần, trong ngân sách token của nó: trên 1,540 câu hỏi LoCoMo, ít hơn 82% token đầu vào so với ngữ cảnh đầy đủ, đạt 96% độ chính xác của ngữ cảnh đầy đủ ([Kết quả benchmark](#kết-quả-benchmark)).

**Agent AI nên lưu tệp ở đâu để các agent khác dùng được?** Hãy lưu chúng trong một Space dùng chung, theo đường dẫn. Claude Code, Codex, Cursor và mọi máy khách MCP hoặc API khác đều kết nối được tới cùng một Space, mỗi bên có quyền riêng.

**Làm sao hoàn tác những thay đổi mà một agent AI đã thực hiện trên tệp dùng chung?** Hãy hoàn nguyên tệp về một phiên bản trước đó. Mỗi thay đổi nội dung trên main tạo ra một phiên bản bất biến, và thao tác hoàn nguyên ghi nội dung cũ thành một phiên bản mới, nên lịch sử vẫn còn nguyên. Để ngăn một agent ghi đè công việc mới hơn, một lần ghi có thể mang theo phiên bản cơ sở của nó (`If-Match` qua REST, `if_match` qua MCP) và sẽ bị từ chối với lỗi `412 precondition_failed` nếu tệp đã thay đổi kể từ đó. Chủ sở hữu Space có thể yêu cầu điều này đối với các agent ghi đè tệp.

**Mirabase so với các hệ thống ký ức khác thế nào?** Trên bảy khả năng về tệp và ký ức mà [mirabase.io/compare](https://mirabase.io/compare) kiểm tra dựa trên tài liệu công khai của từng nhà cung cấp, Mirabase hỗ trợ cả bảy; tài liệu của OpenViking mô tả đầy đủ bốn khả năng, Hindsight ba, Zep hai, Letta một và Mem0 không có khả năng nào ([Câu hỏi thường gặp](#câu-hỏi-thường-gặp)).

**Thêm các câu hỏi khác, mỗi câu có một trang trên mirabase.io:**

- [Có những công cụ ký ức mã nguồn mở nào cho agent AI, và chúng so sánh với nhau ra sao?](https://mirabase.io/glossary/open-source-agent-memory)
- [Một lớp ký ức tự lưu trữ cho agent AI nên cung cấp những gì?](https://mirabase.io/glossary/self-hosted-agent-memory)
- [Hệ thống tệp cho agent AI là gì, và agent lưu tệp ở đâu?](https://mirabase.io/glossary/file-system-for-agents)
- [Vì sao các lần ghi của agent AI nên có quản lý phiên bản, với lịch sử và khả năng quay lui?](https://mirabase.io/glossary/versioned-writes)
- [Claude Code, Codex và Cursor chia sẻ cùng ký ức và tệp thế nào?](https://mirabase.io/glossary/share-memory-between-coding-agents)
- [Máy chủ ký ức MCP là gì?](https://mirabase.io/glossary/mcp-memory-server)
- [Làm sao cấp cho Claude Code ký ức bền qua các phiên?](https://mirabase.io/integrations/claude-code)
- [Làm sao cấp cho Codex ký ức bền qua các phiên?](https://mirabase.io/integrations/codex)
- [Làm sao cấp cho Cursor ký ức dài hạn?](https://mirabase.io/integrations/cursor)

<img alt="Phim: một từ màu xanh nằm giữa 'Memory and' và 'for agents.' lần lượt đổi qua files, versions, branches, permissions, Spaces và knowledge, rồi dừng ở more. Sơ đồ kiến trúc sau đó sáng lên từng phần một dưới bốn chú thích: Files first (File system), Indexed history (Knowledge base), Cited memory (Long-term memory) và Compiled to fit (Context Compiler). Một mũi tên quay về 'Your agent or app' cho thấy trình biên dịch trả về một gói ngữ cảnh cho mỗi nhiệm vụ trong ngân sách token, mọi mục đều có trích dẫn. Phim kết thúc bằng 'Optimal context for your agents.' và mirabase.io." src="../assets/films/00-layers-compiler.gif" width="820">

## Mirabase dùng được với những công cụ nào?

Mirabase kết nối vào các agent, ứng dụng trò chuyện, không gian làm việc và framework mà bạn đã dùng. Mỗi công cụ kết nối qua MCP, CLI hoặc một gói SDK, và tất cả đều có thể làm việc từ cùng một Space gồm tệp, kiến thức và ký ức.

| Công cụ | Mirabase làm gì | Cài đặt |
| --- | --- | --- |
| Claude Code, Codex, Cursor, Windsurf, VS Code, Claude Desktop, DeepSeek Harness | Cấp cho mỗi agent đã kết nối các công cụ MCP cho tệp, tìm kiếm, ký ức và gói ngữ cảnh | `npx @mirabase/mcp install` ([mọi máy khách](../mcp.md#all-clients-on-this-machine)) |
| Gemini CLI, goose | Cấp cho agent các công cụ MCP cho tệp, tìm kiếm, ký ức và gói ngữ cảnh | Dán cấu hình: [Gemini CLI](../../integrations/mcp/hosts/gemini-cli/README.md) · [goose](../../integrations/mcp/hosts/goose/README.md) |
| Claude, ChatGPT | Đưa Space Mirabase Cloud của bạn vào cuộc trò chuyện qua một connector mà bạn đăng nhập | Thêm `https://api.mirabase.io/mcp` làm connector ([ứng dụng trò chuyện được lưu trữ](../mcp.md#hosted-chat-apps)) |
| Orca | Cấp cho các agent mà Orca chạy trên một máy chủ một máy chủ Mirabase dùng chung | Máy chủ tùy chỉnh với địa chỉ `/mcp` và tiêu đề `Authorization` ([Orca](../mcp.md#orca)) |
| Multica | Kết nối mỗi agent Multica bằng khóa riêng của nó, để các lần ghi mang tên riêng của agent đó | Tab MCP của agent ([Multica](../mcp.md#multica)) |
| Obsidian | Nhập ghi chú, tệp đính kèm và canvas trong vault của bạn thành các tệp có quản lý phiên bản để agent tìm kiếm | `mirabase sync <vault> --space <id> --once`, rồi hợp nhất nhánh mà lệnh in ra ([Obsidian](../sdks.md#import-an-obsidian-vault)) |
| Claude Code và Codex trên nhiều git worktree | Điều phối các phiên song song bằng bàn giao, khóa thuê chỉnh sửa tệp và một khóa cho mỗi vai trò | `/mirabase:team-init` trong Claude Code, rồi `/mirabase:team-assign` cho mỗi worktree còn lại, kèm `--codex` cho Codex ([mirabase/skills](https://github.com/mirabase/skills#several-agents-on-one-project)) |
| LangChain, LangGraph, LlamaIndex, OpenAI Agents SDK, Mastra, CrewAI, Vercel AI SDK | Thêm công cụ, bộ truy xuất hoặc kho ký ức của Mirabase, tùy framework | Các gói npm và PyPI ([tích hợp](../../integrations/README.md#integrations)) |

## Bắt đầu nhanh

**Tôi bắt đầu dùng Mirabase thế nào?**

- **Trong công cụ AI của bạn, không cần cài gì.** Kết nối Claude, ChatGPT, Cursor, Claude Code hoặc Codex với Mirabase Cloud: [chọn công cụ của bạn](../mcp.md#pick-your-ai-tool). Với Cursor hoặc VS Code, một cú nhấp là thêm xong: [Cursor](https://cursor.com/en/install-mcp?name=mirabase&config=eyJ1cmwiOiJodHRwczovL2FwaS5taXJhYmFzZS5pby9tY3AifQ==), [VS Code](https://insiders.vscode.dev/redirect/mcp/install?name=mirabase&config=%7B%22type%22%3A%22http%22%2C%22url%22%3A%22https%3A%2F%2Fapi.mirabase.io%2Fmcp%22%7D).
- **Trong mã, với khóa Cloud.** Dùng [REST API hoặc một SDK](../sdks.md).
- **Trên máy của chính bạn.** Tự chạy, ở phần dưới.

**Bạn đến từ một hệ thống ký ức khác?** [Chuyển ký ức, cuộc trò chuyện và tài liệu của bạn sang bằng một lệnh duy nhất](#migrate).

Để thử ghi tệp, lịch sử phiên bản và tìm kiếm mà không cần khóa mô hình, hãy [chạy một container Docker](#chạy-trong-một-container-duy-nhất). Để cài đặt một trợ lý lập trình, hãy [để agent của bạn cài đặt bản starter](#để-agent-tự-cài-đặt-cho-bạn).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/quickstart-flow-en-dark.svg">
  <img alt="Mirabase nên chạy ở đâu? Trên máy của bạn (Docker) → Bản starter cục bộ: Để Claude Code hoặc Codex cài đặt cho bạn / Chạy trình cài đặt → Cài đặt mô hình cho ký ức và câu trả lời (khóa nhà cung cấp hoặc Ollama) → Kết nối một agent qua MCP, hoặc dùng SDK, CLI hay REST API. Không có máy chủ để vận hành → Mirabase Cloud: Đăng nhập tại console.mirabase.io và tạo khóa API → Kết nối một agent qua MCP, hoặc dùng SDK, CLI hay REST API." src="../assets/quickstart-flow-en-light.svg" width="560">
</picture>

| | Tự lưu trữ | Mirabase Cloud |
| --- | --- | --- |
| Cách bắt đầu | [Để agent tự cài đặt cho bạn](#để-agent-tự-cài-đặt-cho-bạn), hoặc [chạy trình cài đặt](#chạy-trình-cài-đặt) | [Đăng nhập bằng GitHub hoặc email](https://console.mirabase.io) và tạo khóa API ([chi tiết](#dùng-mirabase-cloud)) |
| Cần có | Docker với 6 GiB bộ nhớ và 12 GB đĩa trống | Một tài khoản GitHub hoặc một địa chỉ email |
| Mô hình | Tìm kiếm ngữ nghĩa cục bộ có sẵn. Chọn một mô hình ngôn ngữ cho ký ức và câu trả lời có trích dẫn: khóa của nhà cung cấp hoặc Ollama | Đã bao gồm: tìm kiếm ngữ nghĩa, trích xuất ký ức và câu trả lời có trích dẫn hoạt động ngay từ khi đăng ký |
| Địa chỉ API | `http://127.0.0.1:4010` | `https://api.mirabase.io` |
| Phù hợp cho | Toàn quyền kiểm soát dữ liệu: từ bản starter Docker cục bộ tới môi trường production trên một máy chủ, trên Kubernetes hoặc trong tài khoản đám mây của chính bạn ([Triển khai](#triển-khai)) | Cùng engine và API dưới dạng dịch vụ được quản lý: đã bao gồm mô hình, đăng nhập OAuth cho máy khách MCP, không có máy chủ để vận hành |
| Chi phí | Miễn phí và mã nguồn mở theo Apache-2.0; không hạn mức lưu trữ hay số lần ghi hằng tháng, không gửi dữ liệu đo lường sử dụng | Gói miễn phí: 1 GiB lưu trữ, 10,000 lần ghi và 10 triệu token mô hình mỗi tháng; không cần thẻ ([Giá](https://mirabase.io/pricing)) |

<a id="migrate"></a>
### Chuyển dữ liệu từ Mem0, Zep, Letta, Hindsight và các hệ thống khác

`@mirabase/migrate` đọc bản xuất dữ liệu trên đĩa của bạn. Nó không bao giờ liên hệ với dịch vụ kia hay hỏi thông tin đăng nhập của dịch vụ đó. Nó cho thấy chính xác những gì sẽ ghi, và nhập dữ liệu khi bạn thêm `--apply`. Nó không bao giờ trộn hai người dùng cuối vào một Space (`--space-per-user` cấp cho mỗi người một Space riêng), mang theo id nguồn, danh mục và thời gian gốc lên mọi mục, và đọc thử một mẫu từ Mirabase khi hoàn tất.

```bash
npx @mirabase/migrate mem0 memories.json            # in kế hoạch; không gửi gì đi
npx @mirabase/migrate mem0 memories.json --apply    # nhập vào tài khoản của MIRABASE_API_KEY
```

| Từ | Bạn mang theo | Lệnh | Mirabase giữ lại |
| --- | --- | --- | --- |
| Mem0 (Platform hoặc mã nguồn mở) | danh sách ký ức, bản xuất kho vector | `npx @mirabase/migrate mem0 memories.json` | mọi ký ức dưới người dùng, agent, ứng dụng hoặc lần chạy của nó, kèm danh mục và ngày tháng |
| Zep, Graphiti | chuỗi hội thoại, sự kiện, tập dữ liệu | `npx @mirabase/migrate zep thread.json edges.json` | cuộc trò chuyện kèm thời gian của chúng, sự kiện hiện tại thành ký ức, tài liệu thành văn bản |
| Letta | thư mục ký ức, bản sao lưu agent hoặc tệp agent | `npx @mirabase/migrate letta agent.af` | tệp ký ức thành tệp kèm thư mục của chúng, cuộc trò chuyện, đoạn trích lưu trữ |
| Hindsight | kho lưu trữ bank, các trang | `npx @mirabase/migrate hindsight bank.zip` | tài liệu gốc, phiên làm việc thành cuộc trò chuyện, các trang thành tệp |
| MemOS, kho LangGraph và LangMem | bản xuất ký ức, các dòng trong kho | `npx @mirabase/migrate memos textual_memory.json` | ký ức, tùy chọn, hồ sơ có cấu trúc thành tệp |
| Supermemory, Cognee | danh sách đã lưu, thư mục xuất dữ liệu | `npx @mirabase/migrate cognee ./export` | ký ức hiện tại, tài liệu, tập dữ liệu thành cuộc trò chuyện |
| ChatGPT, Claude | bản xuất dữ liệu của bạn | `npx @mirabase/migrate chatgpt export.zip` | mọi cuộc trò chuyện kèm ngày tháng, hướng dẫn tùy chỉnh, tài liệu dự án |
| Bất kỳ hệ thống nào khác | JSON Lines | `npx @mirabase/migrate generic export.jsonl` | ký ức, cuộc trò chuyện và tài liệu |

Hãy chạy lại bất cứ khi nào nguồn đã lớn thêm: ký ức và tin nhắn mới được thêm vào, ký ức đã sửa ở nguồn (các dòng mang id) được sửa tại chỗ, và không có gì bị ghi hai lần. **Điều bạn nhận được trong Mirabase:** tài liệu và cuộc trò chuyện đã nhập trở thành tệp có quản lý phiên bản, và mỗi ký ức chưng cất từ chúng đều trích dẫn phiên bản tệp và câu mà nó xuất phát, đồng thời đi theo tệp khi tệp thay đổi. Cần Node.js 22 trở lên. [Định dạng, các bước xuất dữ liệu và tùy chọn](../../integrations/migrate/README.md) · [tài liệu](https://mirabase.io/developers/integrations)

### Để agent tự cài đặt cho bạn

Mở agent lập trình của bạn trong một thư mục trống và dán prompt này. Bất kỳ agent nào chạy được lệnh shell đều dùng được: Claude Code, Codex, Cursor, Gemini CLI và các agent khác.

```text
git clone --branch v0.12.0 --depth 1 https://github.com/mirabase/mirabase.git
Vào thư mục mirabase. Làm theo các bước 1 và 2 của mục "If you were asked to set Mirabase
up for someone" trong AGENTS.md. Kiểm tra điều kiện tiên quyết, khởi động bản starter
Docker Compose và chạy bản demo. Giữ lại ID phiên bản từ lần chỉnh sửa. Bỏ qua bước xuất khóa gốc.
Hỏi tôi dùng máy khách MCP nào và tôi muốn tiếp nhận bản demo hay bắt đầu dự án của riêng mình.
Với bản demo, chạy các lệnh này và dùng tệp khóa này thay cho agent.env:
./scripts/self-host.sh agent --starter --read-only --space ext:starter-demo --name demo-reader
. ~/.config/mirabase/agent-demo-reader.env
Với một dự án, hãy hỏi có cho phép ghi hay không. Dùng ./scripts/self-host.sh agent --starter
kèm --read-only cho vai trò chỉ đọc hoặc không kèm cho vai trò biên tập. Khóa riêng này dành cho
Space mặc định. Nạp nó bằng . ~/.config/mirabase/agent.env
Làm theo docs/mcp.md để kết nối máy khách với máy chủ cục bộ bằng khóa đã chọn. Cài đặt các
kỹ năng chính thức từ mirabase/skills trừ khi tôi chỉ yêu cầu công cụ. Tắt lưu cuộc trò chuyện
đối với khóa chỉ đọc. Xác minh máy khách liệt kê được máy chủ. Giải thích cách khởi động lại
với tệp khóa đã chọn. Với bản demo, đưa cho tôi lời gọi mira.context này cho một cuộc trò chuyện mới:
{"task":"When do we ship the Quokka release?","space_ids":["ext:starter-demo"],"tier":"fast","render":"json","budget_tokens":2000}
Kiểm tra ngày, trích dẫn /demo/launch.md, so sánh version_id với lần chỉnh sửa và cho thấy tokens_used.
Không bao giờ cấu hình máy khách bằng khóa gốc hay in khóa đầy đủ. Giải thích từng bước.
Nếu một lệnh thất bại, hãy dừng lại và giải thích lý do.
```

Agent tạo một khóa riêng cho máy khách MCP của bạn, với đúng quyền truy cập bạn đã chọn. Khởi động lại máy khách, hoặc bắt đầu một phiên mới, để nạp Mirabase.

### Chạy trình cài đặt

```bash
curl -fsSL https://raw.githubusercontent.com/mirabase/mirabase/main/scripts/install.sh | sh
```

Trình cài đặt tải bản phát hành mới nhất vào `./mirabase`, kéo image engine đã công bố và khởi động bản starter: engine, cơ sở dữ liệu và một mô hình embedding nhỏ. Nó không dùng `sudo`. Cuối cùng nó hỏi mô hình nào trả lời câu hỏi và trích xuất ký ức (khóa nhà cung cấp trong shell của bạn, Ollama, mô hình thay thế tạm cho bản demo, hoặc chưa dùng mô hình nào); bạn có thể kết nối một mô hình sau. Tệp, phiên bản, tìm kiếm theo ý nghĩa và gói ngữ cảnh hoạt động ngay từ đầu. Để đọc script trước, hãy mở [`scripts/install.sh`](../../scripts/install.sh).

Nó kết thúc bằng việc in ra các dòng lệnh cần chạy tiếp. Chúng nạp URL API và khóa vào shell của bạn, rồi chạy bản demo (một lần ghi, một lần chỉnh sửa, diff và một lần tìm kiếm):

```bash
cd mirabase
eval "$(docker compose -f compose.quickstart.yml exec -T engine node dist/starter/main.js env)"
docker compose -f compose.quickstart.yml exec engine node dist/starter/main.js demo
```

Lần khởi động đầu tiên kéo image engine (khoảng 600 MB) và tải một mô hình embedding nhỏ một lần duy nhất (610 MiB) song song, nhờ đó tìm kiếm xếp hạng theo ý nghĩa mà không cần khóa. Các lần khởi động sau tái sử dụng cả hai và chỉ mất vài giây. Trước khi tải bất cứ thứ gì, trình cài đặt kiểm tra Docker, cổng và dung lượng đĩa trống; nếu khởi động thất bại, nó chạy `./scripts/self-host.sh doctor --starter`, lệnh này nêu rõ nguyên nhân và cách sửa. Hãy chạy lại trình cài đặt sau khi sửa: những gì đã tải được giữ nguyên.

Image engine cũng được công bố trên Docker Hub dưới tên [`mirabase/mirabase-engine`](https://hub.docker.com/r/mirabase/mirabase-engine). Để chạy bản starter với image từ Docker Hub, hãy chạy lệnh này trong thư mục `mirabase`:

```bash
echo 'MIRABASE_IMAGE=docker.io/mirabase/mirabase-engine:0.11.8' >> .env
docker compose -f compose.quickstart.yml up -d --wait
```

Dòng trong `.env` giữ engine ở phiên bản đó. Khi bạn [nâng cấp](../self-hosting.md#upgrading), hãy đổi nó sang phiên bản mới, hoặc xóa nó để dùng image của chính bản phát hành.

Sau đó kết nối một agent và mở bảng điều khiển, từ thư mục `mirabase`:

```bash
./scripts/self-host.sh agent --starter     # khóa riêng của agent cho một Space, và các dòng MCP cho máy khách của bạn
./scripts/self-host.sh console --starter   # bảng điều khiển trong trình duyệt của bạn (cần CLI, ở phần dưới)
```

Lệnh `agent` giữ khóa trong `~/.config/mirabase/agent.env`, chỉ bạn đọc được, và không bao giờ in nó ra. `--read-only` cấp một khóa chỉ đọc, `--space ext:<repository>` cấp cho agent một Space riêng, và `--name` kết nối thêm một agent khác. Bảng điều khiển liệt kê mỗi agent kèm Space và khóa của nó.

> [!IMPORTANT]
> **Điều gì hoạt động mà không cần mô hình ngôn ngữ?** Bản starter (do agent của bạn cài đặt hoặc do trình cài đặt) lưu trữ và quản lý phiên bản tệp, tìm kiếm chúng theo ý nghĩa bằng mô hình embedding cục bộ nhỏ của nó và biên dịch các gói ngữ cảnh. Để bật trích xuất ký ức và câu trả lời có trích dẫn, hãy xuất khóa của một nhà cung cấp hoặc chạy Ollama, rồi chạy `./scripts/setup-models.sh` (**Cài đặt mô hình cho ký ức và câu trả lời**, ở phần dưới).
>
> **Từ đánh giá cục bộ tới production.** Stack bắt đầu nhanh được xây dựng cho đánh giá cục bộ: nó gắn vào `127.0.0.1` và dùng mật khẩu cơ sở dữ liệu đặt sẵn. Với dữ liệu thật và production, hãy chạy `./scripts/self-host.sh up`, lệnh này tạo các bí mật và thêm chỉ mục vector, kho đối tượng cùng TLS tự động cho tên miền của bạn (xem [Triển khai](#triển-khai)). `MIRABASE_API_KEY` từ dòng `env` là khóa gốc: không bao giờ đưa nó cho một agent, và đừng khởi động các agent lập trình từ shell đó.

### Chạy trong một container duy nhất

Để thử Mirabase bằng một lệnh duy nhất, image tất cả-trong-một [`mirabase/mirabase`](https://hub.docker.com/r/mirabase/mirabase) chạy engine, cơ sở dữ liệu và một mô hình embedding nhỏ trong một container:

```bash
docker run -d --name mirabase -p 127.0.0.1:4010:4010 -v mirabase-data:/var/lib/mirabase mirabase/mirabase:0.11.8
docker logs -f mirabase                                               # chờ "Mirabase is ready", rồi Ctrl-C
docker exec mirabase node /app/dist/starter/main.js demo
```

Image tất cả-trong-một được công bố trên Docker Hub; [trang bản phát hành](https://github.com/mirabase/mirabase/releases) liệt kê mọi bản phát hành engine.

Lần khởi động đầu tiên tải mô hình embedding (610 MiB) vào volume. Bản demo ghi và chỉnh sửa `/demo/launch.md`; bước 4 cho thấy phiên bản đã chỉnh sửa và “We ship the Quokka release on Monday.” Hãy kết nối một mô hình ngôn ngữ để chạy cả các bước ký ức và trả lời.

Dừng nó bằng `docker stop -t 90 mirabase`, lệnh này cho cơ sở dữ liệu thời gian tắt sạch; volume dữ liệu vẫn còn. `--stop-timeout 90` trên `docker run` đặt cùng thời gian chờ đó cho mọi lần `docker stop`.

Hãy dùng image này cho phát triển và đánh giá cục bộ, và stack đầy đủ cho production ([Triển khai](#triển-khai)). Để thêm một mô hình, hãy [truyền cài đặt mô hình khi chạy docker run](../self-hosting.md#the-all-in-one-image) và tái sử dụng cùng volume. Nếu bạn cần SDK hoặc CLI, hãy nạp khóa gốc trong một shell quản trị riêng. Đừng để nó lọt vào cấu hình của agent.

```bash
eval "$(docker exec mirabase /opt/mirabase/all-in-one/start.sh env)"
```

### Dùng Mirabase Cloud

[Mirabase Cloud](https://mirabase.io/?utm_source=github&utm_medium=readme&utm_campaign=oss) chạy cùng engine và API dưới dạng dịch vụ được lưu trữ. Đăng nhập tại [console.mirabase.io](https://console.mirabase.io) bằng GitHub hoặc bằng mã gửi tới email của bạn, và tạo một khóa API. Các máy khách MCP kết nối tới `https://api.mirabase.io/mcp`; xem [Mirabase Cloud](#mirabase-cloud).

### Kết nối agent hoặc mã của bạn

Các máy khách hoạt động với engine tự lưu trữ và với Mirabase Cloud. Chúng kết nối tới Mirabase Cloud trừ khi bạn đặt địa chỉ engine của mình:

| Máy khách | Lệnh | Cần có |
| --- | --- | --- |
| MCP tự lưu trữ | `npx @mirabase/mcp install --api-url "${MIRABASE_API_URL:?}" --key-env AGENT_KEY --dry-run` | Node.js 22+. [Cấp một khóa agent riêng](../mcp.md#give-the-agent-its-own-key), kiểm tra địa chỉ xem trước, rồi bỏ `--dry-run` |
| MCP Mirabase Cloud | `npx @mirabase/mcp install` | Node.js 22+. Hỏi cần kết nối những agent nào và chúng đăng nhập bằng OAuth hay dùng khóa API ([chi tiết](../mcp.md#all-clients-on-this-machine)) |
| SDK | `npm install @mirabase/sdk` · `pip install mirabase` | `MIRABASE_API_KEY`, cộng thêm `MIRABASE_API_URL` cho engine của riêng bạn ([Dùng trong mã](#dùng-trong-mã)) |
| CLI | `brew tap mirabase/tap && brew trust --tap mirabase/tap && brew install mirabase/tap/mirabase` · `npm install -g @mirabase/cli` | macOS hoặc Linux; `MIRABASE_API_KEY`, cộng thêm `MIRABASE_API_URL` cho engine của riêng bạn ([CLI](../sdks.md#cli)) |

**Mỗi agent một trang**, với các bước, một bước kiểm tra và những lỗi thường gặp: [Claude Code](../integrations/claude-code.md) · [Codex](../integrations/codex.md) · [Cursor](../integrations/cursor.md) · [VS Code](../integrations/vscode.md) · [Windsurf](../integrations/windsurf.md) · [Claude Desktop](../integrations/claude-desktop.md) · [Gemini CLI](../integrations/gemini-cli.md) · [DeepSeek Harness](../integrations/deepseek-harness.md).

Để duyệt tệp, phiên bản và ký ức trong trình duyệt, hãy cài CLI và chạy `./scripts/self-host.sh console` trong bản sao của stack một máy (`--starter` cho bản starter), hoặc `mirabase web --open` trong shell nơi bạn đã nạp URL API và khóa ([bảng điều khiển](../sdks.md#the-console)).

<details><summary>Cài đặt mô hình cho ký ức và câu trả lời</summary>

Xuất một khóa nhà cung cấp (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, …) hoặc chạy Ollama, rồi chạy `./scripts/setup-models.sh`. Nó liệt kê những gì tìm thấy, hỏi dùng cái nào, ghi `.env`, khởi động lại engine và kiểm tra mỗi mô hình bằng một lời gọi thật ([Cấu hình](../configuration.md#models)).

Để xem toàn bộ vòng lặp mà không cần mô hình, `./scripts/setup-models.sh --provider stand-in` kết nối một mô hình thay thế tạm trích lại các câu nguồn, để bạn kiểm tra từng bước. Nó không chạy mô hình ngôn ngữ nào; hãy kết nối mô hình của bạn trước khi xử lý tệp của chính mình.

**Ký ức cho các tệp bạn đã lưu trước đó.** Khi `./scripts/setup-models.sh` kết nối một mô hình thật, nó đếm các tệp đã lưu trước khi mô hình được kết nối, hoặc đã được mô hình thay thế tạm xử lý, và đề nghị trích xuất hoặc làm mới ký ức của chúng (`docker compose -f compose.quickstart.yml exec engine node dist/starter/main.js redistill`: một lời gọi mô hình cho mỗi tệp, ở chế độ nền).

Cấu hình đặt sẵn DashScope dùng vùng Singapore (quốc tế). Với khóa từ vùng Trung Quốc đại lục (Bắc Kinh), hãy làm theo [Cấu hình](../configuration.md#dashscope-keys-from-mainland-china).

Mirabase dùng những mô hình nào, mô hình nào là tùy chọn, và cái gì được cài ở đâu: [Các mô hình và những gì được cài đặt](../models.md).

</details>

<details><summary>Kết nối máy khách MCP sau trình cài đặt, hoặc bằng tay</summary>

[Để agent tự cài đặt cho bạn](#để-agent-tự-cài-đặt-cho-bạn) làm việc này thay bạn. Sau trình cài đặt, hãy mở agent lập trình của bạn trong thư mục `mirabase` và dán prompt này:

```text
Đọc bước 4 của mục "If you were asked to set Mirabase up for someone" trong AGENTS.md,
và docs/mcp.md. Hỏi tôi dùng máy khách MCP nào và agent chỉ được đọc hay còn được
ghi, rồi tạo một khóa API riêng với quyền truy cập đó và kết nối máy khách với máy chủ
MCP cục bộ bằng khóa ấy. Không bao giờ đặt khóa gốc vào cấu hình máy khách, và đừng
in khóa đầy đủ.
```

Bằng một lệnh: `./scripts/self-host.sh agent --starter` (ở trên). Để làm bằng tay: engine phục vụ một điểm cuối MCP tại `$MIRABASE_API_URL/mcp`. Không bao giờ đặt khóa gốc vào một máy khách dùng lâu dài; nó có toàn quyền tenant và có thể cấp khóa. Hãy cấp cho mỗi agent khóa riêng của nó, giới hạn trong các Space và thư mục nó cần: bằng khóa gốc, tạo một chủ thể (principal) agent, cấp một khóa mà `actor_id` của nó là chủ thể đó và `allowed_space_ids` liệt kê các Space của nó, rồi biến agent thành thành viên của mỗi Space. Quyền truy cập được đặt bởi `grant_capabilities` trên cả chủ thể lẫn khóa: `knowledge:read` với vai trò `viewer` để chỉ đọc, `knowledge:write` với vai trò `editor` để ghi, `knowledge:answer` cho câu trả lời, và `memory:confirm` cho plugin và ký ức dự án. [docs/mcp.md](../mcp.md#give-the-agent-its-own-key) có các lệnh. Trên Mirabase Cloud, hãy tạo khóa của agent trong bảng điều khiển. Khi khóa của agent đã nằm trong `AGENT_KEY`, hãy thêm máy chủ vào máy khách của bạn:

**Claude Code**

```bash
claude mcp add --transport http --scope user mirabase "$MIRABASE_API_URL/mcp" \
  --header "Authorization: Bearer $AGENT_KEY"
```

`--scope user` làm cho máy chủ khả dụng trong mọi thư mục; không có nó, máy chủ chỉ áp dụng cho thư mục nơi bạn chạy lệnh.

**Codex** lưu tên biến môi trường, không lưu khóa, vì vậy hãy xuất `AGENT_KEY` trong shell nơi bạn khởi động Codex. Để giữ khóa cho các shell sau, hãy lưu nó như [docs/mcp.md](../mcp.md#keep-revoke-and-replace-the-key) mô tả và chạy `. ~/.config/mirabase/agent.env` trước khi khởi động Codex:

```bash
codex mcp add mirabase --url "$MIRABASE_API_URL/mcp" --bearer-token-env-var AGENT_KEY
```

Để có ký ức qua các phiên trong Claude Code, plugin [mirabase/skills](https://github.com/mirabase/skills) lưu các cuộc trò chuyện; hãy dùng nó thay cho dòng `claude mcp add` ở trên, không dùng cùng lúc với dòng đó ([cài đặt](../mcp.md#claude-code)). Cùng kho đó có một mục `AGENTS.md` cho Codex.

- **Nạp ít công cụ hơn:** `/mcp?toolsets=core,memory` nạp các bộ công cụ core và memory, cắt giảm khoảng 40% định nghĩa công cụ mà một agent nạp cho mỗi kết nối ([Kết quả benchmark](../benchmarks.md#mcp-tool-definition-tokens)).
- **Các máy khách khác:** [docs/mcp.md](../mcp.md#connect-a-client) có các bước cho Cursor, Claude Desktop và các máy khách khác, cùng những gì mỗi máy khách cần cài đặt.
- **OAuth hoặc khóa API:** Mirabase Cloud hỗ trợ đăng nhập OAuth và khóa API cho máy khách MCP, nhờ đó một máy khách chỉ nhận URL, như Claude hoặc ChatGPT, kết nối được và bạn phê duyệt nó trong bảng điều khiển. Engine tự lưu trữ xác thực bằng khóa API gửi trong tiêu đề `Authorization` ([ứng dụng trò chuyện được lưu trữ](../mcp.md#hosted-chat-apps)).

</details>

<details><summary>Bản starter cần những gì</summary>

- `curl` và `tar` cho trình cài đặt, hoặc Git để bắt đầu từ một bản sao
- Docker Engine 20.10 trở lên với Compose 2.24 trở lên (Docker Desktop, OrbStack hoặc Colima trên macOS; `docker-ce` với `docker-compose-plugin` trên Linux), với 6 GiB bộ nhớ và 12 GB đĩa trống
- Một shell tương thích Bash (trên Windows, hãy dùng WSL 2 với tích hợp Docker Desktop, và sao chép kho bên trong WSL bằng `git` của chính WSL: [Những gì bạn cần](../self-hosting.md#what-you-need)). Bản starter cũng chạy được từ PowerShell: [Windows không có WSL](../configuration.md#windows-without-wsl) có dạng PowerShell của các dòng `git clone`, `eval` và `curl` trong README này
- `jq` cho các lệnh khóa trong [docs/mcp.md](../mcp.md)
- Không cần khóa API mô hình và không cần cài Node.js cục bộ để chạy nó: bản starter chạy trong Docker với một mô hình embedding cục bộ nhỏ, nên tệp, phiên bản và tìm kiếm hoạt động ngay. Câu trả lời và trích xuất ký ức cần một mô hình ngôn ngữ do bạn chọn (xem ghi chú ở trên; các ví dụ trong [Dùng trong mã](#dùng-trong-mã) cần Node.js 20.3 trở lên, Python 3.11 trở lên, hoặc Go). [Những gì bạn cần](../self-hosting.md#what-you-need) có danh sách đầy đủ, và `./scripts/self-host.sh doctor --starter` kiểm tra danh sách đó

</details>

<details><summary>Bắt đầu từ một bản sao thay vì trình cài đặt</summary>

Hoặc bắt đầu từ một bản sao: sao chép bản phát hành, khởi động engine và cơ sở dữ liệu, nạp URL API và khóa vào shell của bạn, rồi chạy bản demo:

```bash
git clone --branch v0.12.0 --depth 1 https://github.com/mirabase/mirabase.git && cd mirabase
docker compose -f compose.quickstart.yml up -d --wait
eval "$(docker compose -f compose.quickstart.yml exec -T engine node dist/starter/main.js env)"
docker compose -f compose.quickstart.yml exec engine node dist/starter/main.js demo
```

Bản sao là của thẻ bản phát hành, nên bản starter kéo image đã công bố của bản phát hành đó. Để thay đổi mã, hãy sao chép `main` thay vào đó (bỏ `--branch` và `--depth`). `main` cũng chỉ tới image đã công bố của bản phát hành mới nhất. Để chạy engine được build từ bản sao của bạn, hãy đặt `MIRABASE_IMAGE=mirabase-engine:local` và thêm `--build` vào dòng `up`. Việc build mất khoảng 6 tới 15 phút, tùy máy và mạng, và cần 12 GB đĩa cùng 6 GiB bộ nhớ. Để kéo image từ Docker Hub thay vào đó, hãy đặt `MIRABASE_IMAGE=docker.io/mirabase/mirabase-engine:0.11.8` (như đã cho thấy ở trên), hoặc một phiên bản mới hơn nếu [Docker Hub liệt kê một phiên bản như vậy](https://hub.docker.com/r/mirabase/mirabase-engine/tags).

</details>

<details><summary>Bản demo cho thấy điều gì: câu trả lời trích dẫn phiên bản nào sau một lần chỉnh sửa</summary>

Bản demo cho thấy một lần ghi, một lần chỉnh sửa, diff và một lần tìm kiếm; khi có mô hình, nó tiếp tục tới ký ức đã trích xuất và một câu trả lời có trích dẫn:

<img alt="Bản ghi terminal: bản demo ghi một tệp, chỉnh sửa nó bằng If-Match, cho thấy cả hai phiên bản, liệt kê các ký ức trích xuất từ phiên bản đã chỉnh sửa và trả lời một câu hỏi kèm trích dẫn tới phiên bản đó." src="../assets/demo.gif" width="820">

<sub>Bản demo chỉnh sửa "Friday" thành "Monday" trong một tệp; cả ký ức đã trích xuất lẫn câu trả lời đều trích dẫn phiên bản đã chỉnh sửa. Được ghi bằng <code>docs/assets/record-demo.sh</code> với bản starter chọn mô hình thay thế tạm làm mô hình của nó (<code>./scripts/setup-models.sh --provider stand-in</code>), ở tốc độ gấp đôi bình thường.</sub>

```text
1. Write /demo/launch.md
   version ver_9b70…
2. Edit "on Friday" to "on Monday" with If-Match: "ver_9b70…"
   version ver_b1d0…
3. History of /demo/launch.md: 2 versions in total, newest first: ver_b1d0…, ver_9b70…
   -We ship the Quokka release on Friday.
   +We ship the Quokka release on Monday.
4. Search: When do we ship the Quokka release?
   /demo/launch.md @ ver_b1d0… (the edited version)
   "We ship the Quokka release on Monday."
5. Memories extracted from the file (processing runs in the background)
   "We ship the Quokka release on Monday."
     from /demo/launch.md @ ver_b1d0… (the edited version)
6. Answer: When do we ship the Quokka release?
   We ship the Quokka release on Monday [c1].
   [c1] /demo/launch.md @ ver_b1d0…
```

Bước 4 tìm thấy câu đã chỉnh sửa và trích dẫn phiên bản mới (`ver_b1d0…`). Bước 5 và 6 cho thấy đầu ra khi đã kết nối một mô hình (`./scripts/setup-models.sh`): bước 5 liệt kê các ký ức trích xuất từ phiên bản đó, mỗi ký ức kèm câu mà nó xuất phát, và bước 6 trả lời kèm trích dẫn tới cùng phiên bản đó.

</details>

<details><summary>Nhật ký, xung đột cổng và dừng bản starter</summary>

Nếu một lệnh thất bại, hãy kiểm tra nhật ký engine bằng `docker compose -f compose.quickstart.yml logs engine`. Nếu `up` dừng với lỗi `port is already allocated`, một chương trình khác đang giữ cổng 4010: thêm `MIRABASE_PORT=4020` vào tệp `.env` nằm cạnh `compose.quickstart.yml` và chạy lại `up`. Sau khi đổi `MIRABASE_PORT`, hãy chạy lại dòng `eval`: nó in ra địa chỉ với cổng mới. [docs/troubleshooting.md](../troubleshooting.md) bao quát thêm các lỗi và cách sửa của chúng, kể cả cách theo dõi các lượt tải của lần khởi động đầu tiên.

Dừng bản starter bằng `docker compose -f compose.quickstart.yml down` (thêm `-v` để xóa dữ liệu và khóa của nó).

</details>

## Xem Mirabase hoạt động

<details name="graph-layout" open>
<summary>Xoắn ốc</summary>

<img alt="Đồ thị ký ức trong bảng điều khiển của Mirabase: toàn bộ bản đồ, rồi con trỏ di chuyển tới ký ức 'The Tern launch is on March 18.' và ba tệp nguồn của nó sáng lên, khung nhìn phóng to quanh ký ức đó, thẻ của nó mở ra liệt kê các nguồn ấy, rồi khung nhìn thu nhỏ trở lại toàn bộ bản đồ." src="../assets/films/console-graph.gif" width="820">

</details>
<details name="graph-layout">
<summary>Dải băng</summary>

<img alt="Đồ thị ký ức trong bảng điều khiển của Mirabase ở bố cục Dải băng: toàn bộ bản đồ, rồi con trỏ di chuyển tới ký ức 'The Tern launch is on March 18.' và ba tệp nguồn của nó sáng lên, khung nhìn phóng to quanh ký ức đó, thẻ của nó mở ra liệt kê các nguồn ấy, rồi khung nhìn thu nhỏ trở lại toàn bộ bản đồ." src="../assets/films/console-graph-ribbon.gif" width="820">

</details>
<details name="graph-layout">
<summary>Lưới</summary>

<img alt="Đồ thị ký ức trong bảng điều khiển của Mirabase ở bố cục Lưới: toàn bộ bản đồ, rồi con trỏ di chuyển tới ký ức 'The Tern launch is on March 18.' và ba tệp nguồn của nó sáng lên, khung nhìn phóng to quanh ký ức đó, thẻ của nó mở ra liệt kê các nguồn ấy, rồi khung nhìn thu nhỏ trở lại toàn bộ bản đồ." src="../assets/films/console-graph-grid.gif" width="820">

</details>

<sub>**Truy vết ký ức của một agent về tận nguồn của nó.** Chọn một ký ức trong đồ thị tương tác của bảng điều khiển (`mirabase web`) để xem các tệp hỗ trợ nó; mỗi ký ức được trích xuất đều trích dẫn phiên bản và câu nguồn của mình.</sub>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/token-chart-dark.svg">
  <img alt="Biểu đồ cột token đầu vào cho mỗi câu hỏi trên LoCoMo, Claude Haiku trả lời: ngữ cảnh Mirabase (tầng deep, ngân sách 4,000 token), 5,510 token ở độ chính xác 82.92%, ít hơn 82% so với toàn bộ cuộc trò chuyện trong prompt, 31,299 token ở độ chính xác 86.10%." src="../assets/token-chart-light.svg" width="820">
</picture>

<sub>LoCoMo, Claude Haiku trả lời: ngữ cảnh Mirabase (tầng deep, ngân sách 4,000 token) dùng ít hơn 82% token đầu vào và giữ được 96% độ chính xác của ngữ cảnh đầy đủ. Token đầu vào tính cả prompt trả lời đầy đủ, hướng dẫn và câu hỏi lẫn ngữ cảnh, nên chúng vượt ngân sách ngữ cảnh. Cài đặt: [Kết quả benchmark](#kết-quả-benchmark).</sub>

## Mục lục

- **Bắt đầu**
  - [Dùng Mirabase với công cụ của bạn](#mirabase-dùng-được-với-những-công-cụ-nào)
  - [Bắt đầu nhanh](#bắt-đầu-nhanh)
    - [Chuyển dữ liệu từ một hệ thống ký ức khác](#migrate)
    - [Để agent tự cài đặt cho bạn](#để-agent-tự-cài-đặt-cho-bạn)
    - [Chạy trình cài đặt](#chạy-trình-cài-đặt)
    - [Chạy trong một container duy nhất](#chạy-trong-một-container-duy-nhất)
    - [Dùng Mirabase Cloud](#dùng-mirabase-cloud)
    - [Kết nối agent hoặc mã của bạn](#kết-nối-agent-hoặc-mã-của-bạn)
  - [Xem Mirabase hoạt động](#xem-mirabase-hoạt-động)
  - [Dùng trong mã](#dùng-trong-mã)
  - [Các điểm khởi đầu khác](#các-điểm-khởi-đầu-khác)
- **Tìm hiểu**
  - [Cách hoạt động](#cách-hoạt-động)
    - [Hệ thống tệp](#1-hệ-thống-tệp)
    - [Cơ sở kiến thức](#2-cơ-sở-kiến-thức)
    - [Ký ức dài hạn](#3-ký-ức-dài-hạn)
    - [Context Compiler](#context-compiler)
    - [Vì sao tệp là cốt lõi](#vì-sao-tệp-là-cốt-lõi)
  - [Chia sẻ một Space giữa các agent](#chia-sẻ-một-space-giữa-các-agent)
  - [Vì sao chọn Mirabase](#vì-sao-chọn-mirabase)
  - [Kết quả benchmark](#kết-quả-benchmark)
  - [Câu hỏi thường gặp](#câu-hỏi-thường-gặp)
- **Triển khai và mở rộng**
  - [Triển khai](#triển-khai)
  - [Mirabase Cloud](#mirabase-cloud)
  - [Tích hợp](#tích-hợp)
  - [Mở rộng Mirabase](#mở-rộng-mirabase)
- **Tham gia**
  - [Lộ trình và yêu cầu tính năng](#lộ-trình-và-yêu-cầu-tính-năng)
  - [Đóng góp](#đóng-góp)
  - [Cộng đồng](#cộng-đồng)
  - [Giấy phép](#giấy-phép)
- **Thêm nữa**
  - [Tài liệu](../README.md)
  - [Lộ trình](../roadmap.md)
  - [Tổng quan kỹ thuật](https://mirabase.io/roadmap/overview)

> [!NOTE]
> **Dành cho các agent AI:** để cài đặt Mirabase, hãy làm theo [AGENTS.md, "If you were asked to set Mirabase up for someone"](../../AGENTS.md#if-you-were-asked-to-set-mirabase-up-for-someone). Để gọi API, hãy bắt đầu với `GET /llms.txt` trên engine đang chạy (các thao tác, quyền và công cụ MCP), và dùng `GET /v2/openapi.yaml` cho lược đồ trường chính xác ([API đầy đủ](#dùng-trong-mã)).

## Dùng trong mã

| Ngôn ngữ | Cài đặt | Hướng dẫn |
| --- | --- | --- |
| TypeScript | `npm install @mirabase/sdk` | [SDK TypeScript](../sdks.md#typescript) |
| Python | `pip install mirabase` | [SDK Python](../sdks.md#python) |
| Go | `go get github.com/mirabase/mirabase/sdk-go@v0.12.0` | [SDK Go](../sdks.md#go) |
| CLI (macOS, Linux) | `brew tap mirabase/tap && brew trust --tap mirabase/tap && brew install mirabase/tap/mirabase` hoặc `npm install -g @mirabase/cli` | [CLI](../sdks.md#cli) |

Trên Debian, Ubuntu hoặc Python của Homebrew, hãy cài SDK trong một môi trường ảo (PEP 668): `python3 -m venv .venv && . .venv/bin/activate && pip install mirabase`.

`main` có thể mô tả những chức năng mà chưa bản phát hành nào có: [nhật ký thay đổi](../../CHANGELOG.md) liệt kê chúng dưới mục "Unreleased". Để xem tài liệu của phiên bản bạn đã cài, hãy mở thẻ của nó, chẳng hạn [`v0.12.0`](https://github.com/mirabase/mirabase/tree/v0.12.0).

Các máy khách đọc địa chỉ và khóa từ `MIRABASE_API_URL` và `MIRABASE_API_KEY`, những biến mà dòng `eval` trong [Bắt đầu nhanh](#bắt-đầu-nhanh) nạp cho bản starter. Không có `MIRABASE_API_URL`, chúng kết nối tới Mirabase Cloud, nơi cần một khóa Mirabase Cloud.

<details><summary>TypeScript</summary>

```ts
import { Mirabase } from "@mirabase/sdk";

const mb = new Mirabase(); // reads MIRABASE_API_URL and MIRABASE_API_KEY

await mb.files.write(
  "/notes/plan.md",
  "# Plan\n\nWe ship on Friday. Tina owns the launch.\n",
  { waitSeconds: 10 },
);
const pack = await mb.context("when do we ship, and who owns it?", {
  budget_tokens: 2000,
  render: "compact",
});
console.log(pack.rendered?.text); // passages and memories, within 2,000 tokens
```

SDK là một mô-đun ES và đoạn mã dùng `await` ở cấp cao nhất: hãy chạy nó bằng Node.js 20.3 trở lên từ một tệp có tên kết thúc bằng `.mjs` (`.mts` cho TypeScript), hoặc trong một dự án mà `package.json` của nó có `"type": "module"`.

</details>

<details><summary>Python</summary>

```python
from mirabase import Mirabase

mb = Mirabase()  # reads MIRABASE_API_URL and MIRABASE_API_KEY

mb.files.write(
    "/notes/plan.md",
    "# Plan\n\nWe ship on Friday. Tina owns the launch.\n",
    wait_seconds=10,
)
pack = mb.context(
    "when do we ship, and who owns it?",
    budget_tokens=2000,
    render="compact",
)
print(pack["rendered"]["text"])  # passages and memories, within 2,000 tokens
```

</details>

<details><summary>Gọi REST API bằng curl</summary>

Khi URL API và khóa đã được nạp, hãy ghi một tệp và tìm kiếm nó:

```bash
curl -fsS -X PUT "$MIRABASE_API_URL/v2/spaces/default/files?path=/notes/plan.md" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: text/markdown" \
  --data-binary 'We ship on Friday. Tina owns the launch.'

curl -fsS -X POST "$MIRABASE_API_URL/v2/retrieval/search" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: application/json" \
  -d '{"query": "who owns the launch"}'

curl -fsS -X POST "$MIRABASE_API_URL/v2/retrieval/context" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: application/json" \
  -d '{"task": "when do we ship, and who owns the launch?", "budget_tokens": 2000}'
```

Phản hồi tìm kiếm trả về `/notes/plan.md` kèm `version_id` từ lần ghi. Lời gọi cuối cùng là Context Compiler: nó nhận `task` (tìm kiếm nhận `query`) và trả về một gói cho nhiệm vụ đó trong `budget_tokens`, với `rendered.text` sẵn sàng để đưa vào một prompt và `items` trích dẫn tệp cùng phiên bản.

</details>

<details><summary>API đầy đủ</summary>

Mọi thao tác còn lại (ký ức, câu trả lời, nhánh, khóa), kèm thân yêu cầu và lỗi của nó, được mô tả trong các nguồn này:

| Nguồn | Nội dung |
| --- | --- |
| `GET /llms.txt` trên một engine đang chạy | Hướng dẫn cho agent; hãy đọc nó trước. Từng thao tác theo mục đích, các quy tắc về khóa và capability, tính lũy đẳng, quên và khôi phục, nhánh, và tên công cụ MCP kèm cú pháp `?toolsets=` |
| `GET /v2/openapi.yaml` trên một engine đang chạy, hoặc [`schema/tsp-output/developer/openapi.public.yaml`](../../schema/tsp-output/developer/openapi.public.yaml) | Tài liệu OpenAPI 3.1 của API dành cho nhà phát triển dưới `/v2` (khoảng 2 MB, 51,000 dòng), cho lược đồ trường chính xác. Tìm một thao tác bằng `grep -n '^  /v2/memories' schema/tsp-output/developer/openapi.public.yaml` hoặc `grep -n 'operationId: Branches_merge'` trên cùng tệp, rồi đọc khối đó |
| [docs/api.md](../api.md) | Đường dẫn và thẻ OpenAPI nào bao quát từng tài nguyên (tệp, nhánh, truy xuất, ký ức, khóa), rồi xác thực, lỗi, ghi có điều kiện, thử lại, phân trang |
| [docs/mcp.md](../mcp.md) | Khóa agent, cài đặt máy khách, danh sách công cụ |
| [AGENTS.md](../../AGENTS.md) | Quy trình cài đặt cho agent lập trình, cùng bố cục, lệnh và quy tắc của kho này |

Trên bản starter, API nằm tại `http://127.0.0.1:4010` (`MIRABASE_PORT` thay đổi nó), nên hai nguồn đầu tiên là `$MIRABASE_API_URL/llms.txt` và `$MIRABASE_API_URL/v2/openapi.yaml`.

Thân yêu cầu khác nhau theo thao tác: tìm kiếm nhận `query`, Context Compiler nhận `task`, và câu trả lời nhận `question`. Câu trả lời cần capability `knowledge:answer` và một mô hình. Hợp nhất một nhánh yêu cầu tiêu đề `Idempotency-Key` và một `message` trong thân ([docs/api.md](../api.md#concurrency-and-retries)). `DELETE /v2/memories/{memory_id}` quên một ký ức theo cách có thể hoàn tác: `POST /v2/memories/{memory_id}/restore` đưa nó trở lại trong 30 ngày theo mặc định. `DELETE /v2/memories/{memory_id}?mode=erase` xóa nó vĩnh viễn. Hãy kiểm tra tên trường trong tài liệu OpenAPI thay vì đoán chúng từ một thao tác khác.

</details>

## Các điểm khởi đầu khác

| Bạn muốn | Bắt đầu với |
| --- | --- |
| Thực hiện những lời gọi đầu tiên từ TypeScript, Python hoặc curl | [docs/quickstart.md](../quickstart.md): ghi một tệp, tìm nó bằng tìm kiếm, nhận một câu trả lời trích dẫn nó, kết nối một agent qua MCP |
| Làm theo một bài hướng dẫn dài hơn | [docs/walkthrough.md](../walkthrough.md): ghi một tệp, chỉnh sửa nó an toàn, đọc lịch sử của nó, làm việc trên một nhánh, tìm kiếm, đặt một câu hỏi |
| Chạy nó trên hạ tầng của riêng bạn | [Tự lưu trữ](../self-hosting.md) |
| Chuyển dữ liệu từ Mem0, Zep, Letta, Hindsight và các hệ thống khác | [Một lệnh duy nhất](#migrate) với [@mirabase/migrate](../../integrations/migrate/README.md): nó phát hiện bản xuất trên đĩa của bạn và giữ lại ký ức, cuộc trò chuyện cùng tài liệu gốc |
| Chuyển giữa Mirabase Cloud và máy chủ của riêng bạn | Mã chuyển đi nguyên vẹn; phiên bản mới nhất của mỗi tệp chuyển đi bằng xuất và nhập Space, và phía đích xây dựng lại ký ức từ chúng bằng mô hình của chính nó ([cái gì chuyển đi và cái gì ở lại](../editions.md#moving-data-between-deployments)) |

## Cách hoạt động

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/layers-dark.svg">
  <img alt="Ba lớp của một Space và Context Compiler: một agent ghi tệp và cuộc trò chuyện; chúng được lưu thành tệp có quản lý phiên bản, được phân tích và lập chỉ mục thành kiến thức, và được biến thành ký ức trích dẫn một phiên bản tệp cùng một câu; Context Compiler rút từ cả ba lớp và trả về một gói ngữ cảnh có trích dẫn cho mỗi nhiệm vụ trong ngân sách token." src="../assets/layers-light.svg" width="680">
</picture>

**Mirabase biến tệp thành ngữ cảnh cho agent thế nào?** Một Space xây dựng ba lớp liên kết với nhau từ cùng dữ liệu nguồn: tệp có quản lý phiên bản, kiến thức đã lập chỉ mục và ký ức dài hạn. Context Compiler đọc xuyên qua cả ba lớp và trả về một gói ngữ cảnh có trích dẫn cho mỗi nhiệm vụ.

### 1. Hệ thống tệp

<img alt="Phim: ba agent chia sẻ một Space, mỗi agent có khóa và vai trò riêng. Agent lập trình ghi mã trực tiếp, lần chỉnh sửa kế hoạch của nhà nghiên cứu chờ phê duyệt, mọi thay đổi đều vào luồng thay đổi, và một tệp được hoàn nguyên về phiên bản trước đó." src="../assets/films/01-file-system.gif" width="820">

Agent ghi tệp theo đường dẫn. Mỗi thay đổi tạo ra một phiên bản bất biến: agent so sánh các phiên bản, hoàn nguyên, làm việc trên nhánh, đề xuất chỉnh sửa để phê duyệt và khôi phục tệp từ thùng rác.

<details><summary>Nội dung phim</summary>

Trong phim, ba agent chia sẻ một Space, mỗi agent có khóa và vai trò riêng. Agent lập trình ghi mã trực tiếp, lần chỉnh sửa kế hoạch của nhà nghiên cứu chờ phê duyệt, mọi thay đổi đều vào luồng thay đổi, và một tệp quay về phiên bản trước đó.

</details>

### 2. Cơ sở kiến thức

<img alt="Phim: bản đồ kiến thức nhóm các sự kiện của một Space theo chủ đề, liên kết các tệp nêu tên cùng người và công ty, đánh dấu một bản trùng lặp và một hợp đồng đã bị thay thế, cộng một cột bảng mà không cần mô hình, và trả về một sự kiện trích dẫn launch.md ở phiên bản 2." src="../assets/films/02-knowledge-base.gif" width="820">

Mỗi phiên bản, kể cả bảng, được phân tích, chia đoạn và lập chỉ mục cho tìm kiếm toàn văn và tìm kiếm vector.

<details><summary>Nội dung phim</summary>

Trong phim, bản đồ kiến thức, bật mặc định trong mọi cách triển khai (Mirabase Cloud, container đơn, bản starter, stack một máy, chart Helm và mẫu đám mây), nhóm các sự kiện của một Space theo chủ đề bằng một mô hình trò chuyện (`./scripts/setup-models.sh` bật chủ đề), liên kết các tệp nêu tên cùng người và công ty, đánh dấu một tệp trùng lặp và một hợp đồng đã bị thay thế, và cộng một cột bảng mà không cần mô hình.

</details>

### 3. Ký ức dài hạn

<img alt="Phim: các dòng trò chuyện trở thành ký ức trích dẫn nguồn của chúng. Sau khi chuyển từ Berlin tới Lisbon, ký ức Berlin vẫn nằm trong lịch sử và các lần đọc trả về Lisbon; yêu cầu quên một số điện thoại ẩn nó đi kèm khả năng hoàn tác; một phiên mới dùng các tùy chọn đã lưu." src="../assets/films/03-memory.gif" width="820">

Các sự kiện từ tệp và cuộc trò chuyện trở thành ký ức, mỗi ký ức trích dẫn một phiên bản tệp và một câu, và chúng đi theo tệp khi tệp thay đổi.

<details><summary>Nội dung phim</summary>

Trong phim, các dòng trò chuyện trở thành ký ức trích dẫn nguồn của chúng. Sau khi chuyển từ Berlin tới Lisbon, ký ức Berlin vẫn nằm trong lịch sử và các lần đọc trả về Lisbon; việc quên một số điện thoại ẩn nó đi, và việc đó có thể hoàn tác; một phiên mới dùng các tùy chọn đã lưu.

</details>

### Context Compiler

<img alt="Phim: một nhiệm vụ có nhiều ngữ cảnh hơn ngân sách 4,000 token của nó, và POST /v2/retrieval/context biên dịch một gói ngữ cảnh có trích dẫn trong ngân sách đó. Trên LoCoMo với Claude Haiku trả lời, 5,510 token đầu vào cho mỗi câu hỏi thay vì 31,299 cho toàn bộ cuộc trò chuyện, ở độ chính xác 82.92% so với 86.10%." src="../assets/films/04-context-compiler.gif" width="820">

Một lời gọi trả về một gói có trích dẫn cho một nhiệm vụ, rút từ cả ba lớp, được kiểm tra lại quyền truy cập của người gọi và vừa với ngân sách token.

<details><summary>Nội dung phim</summary>

Trong phim, một nhiệm vụ có nhiều ngữ cảnh hơn ngân sách 4,000 token của nó, và `POST /v2/retrieval/context` biên dịch một gói có trích dẫn trong ngân sách đó. Trên 1,540 câu hỏi LoCoMo, ngữ cảnh Mirabase dùng 5,510 token đầu vào cho mỗi câu hỏi thay vì 31,299 và giữ được 96% độ chính xác của ngữ cảnh đầy đủ ([Kết quả benchmark](#kết-quả-benchmark)).

</details>

### Vì sao tệp là cốt lõi

<img alt="Phim: launch.md được ghi ở phiên bản 1 và tìm kiếm được ngay; các sự kiện và ký ức được trích xuất, mỗi cái trích dẫn phiên bản 1. Việc chỉnh sửa Friday thành Monday chuyển ký ức không thay đổi sang phiên bản 2 và thay thế ký ức Friday, nên câu trả lời cho việc khi nào phát hành là Monday, trích dẫn launch.md ở phiên bản 2." src="../assets/films/05-files-to-memory.gif" width="820">

Mirabase coi tệp nguồn là nguồn sự thật duy nhất và suy ra phiên bản, đoạn trích tìm kiếm cùng ký ức từ chúng, nhờ đó ký ức luôn cập nhật theo tệp.

<details><summary>Ký ức đi theo một tệp qua các lần chỉnh sửa, xóa và xóa vĩnh viễn thế nào</summary>

Khi "Friday" trở thành "Monday" trong `launch.md`, những ký ức trích dẫn các câu không thay đổi chuyển sang phiên bản mới ngay lập tức; những ký ức gắn với câu đã chỉnh sửa được trích xuất lại và thay thế trong một giao dịch duy nhất, hoặc bị cho nghỉ sau một thời gian ân hạn (6 giờ theo mặc định) nếu không có cập nhật nào đến. Xóa một tệp ẩn ký ức của nó, khôi phục tệp đưa chúng trở lại, và xóa vĩnh viễn loại bỏ chúng trừ khi một nguồn khác vẫn hỗ trợ chúng.

</details>

<details><summary>Bên dưới bề mặt</summary>

- **Một tiến trình engine với các vai trò.** Một engine Node.js duy nhất (`apps/mirabase-engine`) phục vụ `/v2`, `/mcp` và các công việc nền; `MIRABASE_ROLE` chọn bất kỳ tổ hợp nào của `ingest` (ghi), `retriever` (đọc) và `worker` (công việc nền), hoặc cả ba khi không đặt.
- **Một cơ sở dữ liệu chính cho trạng thái và công việc.** Cơ sở dữ liệu chính lưu tệp, phiên bản, đoạn, ký ức và hàng đợi công việc, với bảo mật cấp hàng giữa các tenant và không cần một trình môi giới tin nhắn riêng.
- **Bản gốc và vector.** Tệp gốc nằm trong một kho đối tượng hoặc một thư mục cục bộ; vector dày đặc nằm trong một chỉ mục vector hoặc, trong bản starter, trong cơ sở dữ liệu chính.
- **Mô hình dưới dạng điểm cuối HTTP.** Các mô hình embedding, xếp hạng lại và trò chuyện có thể cắm vào và kết nối qua HTTP.
- **Kiểm tra lại trước khi trả về.** Mọi ứng viên tìm kiếm đều được kiểm tra đối chiếu cơ sở dữ liệu chính về quyền truy cập của người gọi và phiên bản hiện tại trước khi được trả về.

Về vòng đời ký ức (từ ghi tới quên), đường đi của yêu cầu, bố cục kho và các công thức mở rộng, xem [docs/architecture.md](../architecture.md) (hoặc [AGENTS.md](../../AGENTS.md) cho agent lập trình).

</details>

## Chia sẻ một Space giữa các agent

**Nhiều agent chia sẻ ngữ cảnh thế nào mà không ghi đè công việc của nhau?** Mỗi agent có thể có khóa riêng cùng vai trò người xem hoặc biên tập, và làm việc trên cùng tệp, kiến thức và ký ức như các agent còn lại. Các lần ghi có điều kiện (`If-Match`) từ chối một lần chỉnh sửa dựa trên phiên bản đã lỗi thời, và chủ sở hữu Space có thể yêu cầu chúng đối với các agent.

- **Cùng một dữ liệu cho mọi máy khách.** Claude Code, Codex, Cursor và mọi máy khách MCP khác kết nối tới cùng một Space tại `/mcp`; các SDK và REST API chạm tới cùng dữ liệu đó.
- **Kiểm tra trước khi ghi đè.** Đọc một tệp để lấy `etag` của nó (`mira.files.read` qua MCP) và gửi nó dưới dạng `If-Match` (`if_match` trong MCP) khi bạn ghi. Nếu một phiên bản khác đã được ghi trong lúc đó, lần ghi thất bại với lỗi `412 precondition_failed` và không có gì bị ghi đè.
  Các Space mới bật `require_if_match_for_agents`, ngoại trừ Space mặc định của một bản cài đặt hoặc tài khoản mới, và chủ sở hữu Space có thể chuyển đổi nó. Khi nó bật, một agent ghi đè một tệp hiện có mà không có `If-Match` sẽ nhận lỗi `428 precondition_required` và được bảo đọc lại rồi thử lại.
- **Xem ai đã thay đổi điều gì.** Một phiên bản mới ghi lại người ghi của nó: kết nối mà nó đi qua (một kết nối MCP, một ủy quyền hoặc một khóa) và tên khóa của kết nối đó tại thời điểm ấy, chẳng hạn "Claude" hoặc "Cursor". Tên luôn là tên của một khóa, không bao giờ là điều máy khách tự nói về mình; khi một người ghi trong một phiên hoặc một ủy quyền, luồng thay đổi và hoạt động cho thấy tên hiển thị của người đó. Một đề xuất đã được phê duyệt giữ tên của kết nối đã đề xuất nó. Bất kỳ ai đọc được Space đều thấy tên trong danh sách phiên bản và biên nhận của một lần ghi tệp (`written_by`), cùng trong `mira_history` và `mira_save` qua `/mcp/lean`; chi tiết khóa và máy khách chỉ hiển thị cho quản trị viên tenant.
  Một lần ghi tệp (`PUT` hoặc `PATCH files`, hoặc `mira_save`) có thể mang một `message` một dòng và phiên bản mà nó dựa trên (`If-Match`, thứ thực thi nó, hoặc `base_version_id`, thứ ghi lại nó); một lần ghi mà cơ sở của nó không phải phiên bản mới nhất sẽ bị đánh dấu `stale_base`. Những lần ghi này cũng ghi lại các dòng chúng thêm và xóa đối với tệp văn bản tối đa 1 MiB ([chi tiết](../api.md#several-agents-in-one-space)).
  Luồng thay đổi liệt kê các thay đổi, và hoạt động (`mira.activity` qua MCP) nhóm các thay đổi gần đây theo chủ thể, không theo kết nối: các agent kết nối dưới cùng một người xuất hiện dưới dạng người đó. Cả hai đều nhận bộ lọc `actor_id`, `exclude_actor` và `session_id` và cho thấy tên hiển thị của chủ thể (`actor_display_name` trong luồng thay đổi). Không có `session_id`, hoạt động còn đếm cả những lần ghi bị từ chối với lỗi 412 hoặc 428.
- **Mang ngữ cảnh vào một phiên.** Với plugin Claude Code, một phiên bắt đầu với những gì Mirabase nhớ và những gì đã thay đổi trong ba ngày qua, và cuộc trò chuyện của nó được lưu vào Space.
  Trong một bản sao được cài đặt bằng script `mirabase-team` của plugin, các phiên Claude Code và Codex còn ghi một bản bàn giao (nhiệm vụ, ghi chú cuối, tệp đã chỉnh sửa, thay đổi chưa commit, các mục còn mở) khi chúng dừng, nén ngữ cảnh hoặc kết thúc, và phiên tiếp theo bắt đầu với bản bàn giao trước đó cùng những bản bàn giao gần đây của các agent khác.
  Ở đó, mỗi phiên nhận một khóa thuê chỉnh sửa trên các tệp nó thay đổi: theo mặc định, thay đổi đầu tiên đối với một tệp mà một phiên khác đang chỉnh sửa sẽ bị dừng trước khi bất cứ thứ gì được ghi, và agent được bảo hỏi người dùng. Khóa thuê điều phối các agent chạy các hook; con người chỉnh sửa tự do bất cứ lúc nào.

<details><summary>Khác biệt giữa các máy khách</summary>

`npx @mirabase/mcp install` ghi cấu hình cho Claude Code, Codex, Cursor, Windsurf, VS Code, Claude Desktop và DeepSeek Harness (từ 0.11.5). Claude Code chạy các hook của plugin theo mặc định, và `assign --codex` (ở dưới) cấp cho một bản sao Codex cùng các hook đó, nhờ vậy bàn giao, khóa thuê chỉnh sửa và lưu cuộc trò chuyện hoạt động ở cả hai. Không có các hook, Codex kết nối qua MCP và đọc một mục trong `AGENTS.md`. Cursor và các máy khách MCP khác nhận bộ công cụ đầy đủ cho tệp, tìm kiếm, ký ức và gói ngữ cảnh; các hook trong Claude Code và Codex bổ sung lưu cuộc trò chuyện, bàn giao và khóa thuê chỉnh sửa lên trên.

`mirabase-team init` tạo một agent cho mỗi vai trò (lead, worker, reviewer, reader), mỗi agent có khóa và tên hiển thị riêng; worker thay đổi tệp của các agent khác qua đề xuất, và reader chỉ đọc. `assign --codex` cấp cho một bản sao Codex cùng các hook đó: bàn giao và khóa thuê chỉnh sửa của nó hoạt động, và cuộc trò chuyện của nó được lưu vào Space như của Claude Code. Các lệnh nằm trong [mirabase/skills](https://github.com/mirabase/skills#several-agents-on-one-project).

</details>

Cài đặt: [docs/mcp.md](../mcp.md#connect-a-client). Quy tắc cho nhiều agent trong một Space: [docs/api.md](../api.md#several-agents-in-one-space).

## Vì sao chọn Mirabase

Bạn viết mã trong Cursor, soạn đề xuất trong Claude và nghiên cứu trong ChatGPT, và tới cuối tuần bạn trở thành chiếc clipboard bằng người, sao chép và dán giữa chúng. Các mô hình đã thông minh rồi. Điều chúng thiếu là bạn: công việc của bạn, quyết định của bạn, và những gì đã thay đổi từ hôm qua. Mirabase cấp cho mọi agent bạn ủy quyền một Space gồm tệp, kiến thức và ký ức, với phiên bản và rà soát cho mỗi tệp, ký ức đi theo tệp mà chúng xuất phát, và quyền do máy chủ thực thi, bởi mô hình đặt trần cho một agent còn hạ tầng đặt năng suất cho cả nhóm. [Đọc lý do chúng tôi xây dựng Mirabase](https://mirabase.io/motivation).

<table>
<tr>
<td><a href="https://mirabase.io/use-cases#06-stale-memory"><img alt="Phim: trong plan.md ngày giao hàng chuyển từ Friday sang Monday. Một ký ức thông thường vẫn nói Friday; ký ức Mirabase trích dẫn phiên bản tệp và câu, chuyển sang V2, và agent tiếp theo lên lịch cho Monday." src="https://mirabase.io/media/films/06-stale-memory.gif" width="420"></a><br><sub>Tệp đã thay đổi. Ký ức có thay đổi không?</sub></td>
<td><a href="https://mirabase.io/use-cases#07-overwrite"><img alt="Phim: bạn chỉnh sửa slide 8 của deck.pptx trong khi Agent 2 giữ một bản sao từ mười phút trước. Lần ghi của nó, dựa trên V6, bị từ chối; Agent 2 đọc V7 và đề xuất thay đổi của mình dưới dạng diff, thứ giữ nguyên slide 8 của bạn; bạn rà soát nó và hợp nhất." src="https://mirabase.io/media/films/07-overwrite.gif" width="420"></a><br><sub>Ai đã ghi đè slide 8?</sub></td>
</tr>
<tr>
<td><a href="https://mirabase.io/use-cases#08-right-context"><img alt="Phim: một hợp đồng 50 trang và hai agent. Context Compiler cấp cho agent pháp lý trang 12 với điều khoản trách nhiệm và trích dẫn của nó, và cấp cho agent hành chính một dòng: Contract signed." src="https://mirabase.io/media/films/08-right-context.gif" width="420"></a><br><sub>Một hợp đồng. Hai agent. Cùng ngữ cảnh?</sub></td>
<td><a href="https://mirabase.io/use-cases#09-context-follows-you"><img alt="Phim: Claude, Cursor và ChatGPT mỗi cái đều bắt bạn giải thích lại dự án. Khi kết nối qua MCP tới một Space gồm tệp, kiến thức và ký ức, chúng và một agent mới bắt đầu với cùng ngữ cảnh." src="https://mirabase.io/media/films/09-context-follows-you.gif" width="420"></a><br><sub>Ba trợ lý AI. Bạn là clipboard.</sub></td>
</tr>
</table>

**Vì sao dùng Mirabase cho ký ức agent và RAG?** Mirabase thay thế một dịch vụ ký ức, kho lưu trữ tệp và một pipeline RAG nối với nhau bằng một engine Apache-2.0 duy nhất: nó quản lý phiên bản các tệp nguồn của bạn, lập chỉ mục nội dung của chúng, gắn mỗi ký ức đã trích xuất với câu mà nó xuất phát và biên dịch ngữ cảnh có trích dẫn trong ngân sách token ([nó so sánh thế nào](https://mirabase.io/compare)).

<details><summary>Năm lý do chọn Mirabase</summary>

- **Tệp có quản lý phiên bản với diff, nhánh và quay lui.** Mỗi thay đổi tạo ra một phiên bản bất biến mà bạn có thể liệt kê, so sánh diff và hoàn nguyên, cùng với nhánh, ảnh chụp trạng thái và thùng rác. Mirabase phân tích văn bản, Markdown, PDF, tài liệu Office và trang web, cộng thêm hình ảnh và âm thanh khi bạn cấu hình OCR và chuyển âm.
- **Ký ức gắn với nguồn mà bạn có thể rà soát, sửa và khôi phục.** Ký ức trích xuất từ tệp và cuộc trò chuyện trích dẫn phiên bản và câu mà chúng xuất phát, và đi theo tệp khi tệp thay đổi; ký ức bạn tự ghi trực tiếp có thể mang theo nguồn. Ký ức chưng cất từ tệp, văn bản hoặc trang web mà một agent ghi qua công cụ MCP bắt đầu dưới dạng ứng viên, nằm ngoài truy xuất; người có `memory:confirm` xác nhận chúng cho truy xuất hoặc từ chối chúng. Khi một sự kiện thay đổi ("moved to Lisbon" sau "lives in Berlin"), ký ức cũ vẫn nằm trong lịch sử với `replaced_by`, và các lần đọc trả về giá trị hiện tại trước. Bạn có thể sửa một ký ức, quên nó (theo mặc định bạn khôi phục được trong 30 ngày), hoặc xóa nó vĩnh viễn.
- **Thấy chính xác ngữ cảnh một agent nhận được.** Trong bảng điều khiển (Mirabase Cloud, hoặc `mirabase web` trên máy của bạn), con người duyệt tệp và phiên bản, ký ức kèm nguồn của chúng, và những gì một agent nhận được cho một câu hỏi. Agent nhận một gói ngữ cảnh trong ngân sách token; mỗi mục trích dẫn một phiên bản tệp và được kiểm tra lại quyền truy cập của người gọi. Một File Card cho agent biết một tệp chứa gì trước khi nó đọc tệp. `POST /v2/retrieval/answer` trích dẫn các phiên bản tệp và trả về `status: "abstained"` khi không nội dung đã lưu nào hỗ trợ một câu trả lời.
- **Tự lưu trữ, với sao lưu toàn bộ volume và xuất tệp.** Engine dùng Apache-2.0 và không gửi dữ liệu đo lường sử dụng. Chạy nó trên một máy hoặc trên cụm của riêng bạn với cùng image. Trên bản starter và stack một máy, `./scripts/self-host.sh backup` và `restore` sao chép mọi volume dữ liệu (thêm `--starter` trên bản starter), nhờ đó ký ức và lịch sử phiên bản đều được bao gồm. Để chuyển sang một cách triển khai khác, một lần xuất Space đóng gói phiên bản mới nhất của mỗi tệp thành một tar, và phía đích xây dựng lại ký ức của chúng bằng mô hình của chính nó ([cái gì chuyển đi](../editions.md#moving-data-between-deployments)).
- **Mở rộng mở, dạng mô-đun cho mô hình, tìm kiếm và xử lý tệp.** Mô hình, embedding, bộ xếp hạng lại, OCR và chuyển âm nằm sau các cổng có kiểu: dùng bất kỳ điểm cuối tương thích OpenAI nào hoặc Ollama, hoặc thêm một plugin. Tìm kiếm dày đặc chạy trong một chỉ mục vector, hoặc bên trong cơ sở dữ liệu chính cho các triển khai nhỏ; tệp đi tới kho đối tượng hoặc đĩa cục bộ; và các SDK, CLI cùng tích hợp framework nằm trong kho này. Xem [Mở rộng Mirabase](../architecture.md#extending-mirabase).

</details>

## Kết quả benchmark

Mirabase cấp cho một agent những gì một nhiệm vụ cần với ít token hơn. Trên 1,540 câu hỏi LoCoMo, các gói ngữ cảnh của nó dùng ít hơn 82% token đầu vào so với toàn bộ cuộc trò chuyện (5,510 thay vì 31,299 cho mỗi câu hỏi) và giữ được 96% độ chính xác của ngữ cảnh đầy đủ. Trên một tập dự án tổng hợp được giữ riêng để kiểm tra, các gói ngữ cảnh trả lời đúng 22/22 câu hỏi với 8,829 token, trong khi tìm kiếm 20 đoạn trích hàng đầu trả lời đúng 18/22 với 18,856 token. Qua MCP, việc nạp các bộ công cụ core và memory cắt giảm khoảng 40% định nghĩa công cụ mà một agent nạp cho mỗi kết nối. Cài đặt và phương pháp cho mọi kết quả: [docs/benchmarks.md](../benchmarks.md).

### Mirabase tiết kiệm bao nhiêu token đầu vào trên LoCoMo?

| Cài đặt (LoCoMo, 1,540 câu hỏi, Claude Haiku trả lời) | Token đầu vào cho mỗi câu hỏi | Độ chính xác |
| --- | --- | --- |
| **Ngữ cảnh Mirabase** (tầng deep, ngân sách 4,000 token) | **5,510** | 82.92% |
| Toàn bộ cuộc trò chuyện trong prompt | 31,299 | 86.10% |

**Phương pháp.** Mirabase chạy cả hai nhánh với cùng câu hỏi, prompt trả lời, mô hình trả lời và giám khảo (Claude Haiku 5.5, 3 lần chạy giám khảo): nhánh Mirabase trên API `/v2` của kho này vào 2026-12-02, nhánh toàn bộ cuộc trò chuyện vào 2026-11-13. Token đầu vào bao gồm prompt trả lời đầy đủ (hướng dẫn, câu hỏi và ngữ cảnh), đó là lý do ngân sách ngữ cảnh 4,000 token cho ra 5,510 token đầu vào. **Phạm vi.** 1,540 câu hỏi không đối kháng, tập mà khung EverOS đánh giá (nó bỏ qua 446 câu đối kháng). Biểu đồ nằm trong [Xem Mirabase hoạt động](#xem-mirabase-hoạt-động).

### Gói ngữ cảnh so với tìm kiếm mặc định thế nào?

Trên 22 câu hỏi được giữ riêng về một kho dự án tổng hợp, các gói ngữ cảnh của Mirabase trả lời đúng 22/22 với 8,829 token trong 22 lời gọi; tìm kiếm mặc định trả lời đúng 18/22 với 18,856 token.

| Phương pháp (22 câu hỏi được giữ riêng về một kho dự án tổng hợp) | Đúng | Tổng token |
| --- | --- | --- |
| Gói ngữ cảnh Mirabase, một lời gọi cho mỗi câu hỏi | 22 / 22 | 8,829 |
| Tìm kiếm mặc định (20 đoạn trích hàng đầu) | 18 / 22 | 18,856 |

**Khi bật lớp kiến thức, các gói ngữ cảnh dùng ít hơn thêm 18% token và lại trả lời đúng cả 22/22.** Các gói ngữ cảnh đạt 22/22 với các mô hình thay thế dựa trên từ thay cho mô hình embedding và xếp hạng lại. Cài đặt: Mirabase chạy nó vào 2026-12-02 với một bản build của kho này; Claude Haiku 5.5 trích xuất, trả lời và làm giám khảo ([cài đặt và phương pháp](../benchmarks.md#layered-evaluation-files-knowledge-memory-context-and-handoff)). Các gói ngữ cảnh cần một lời gọi cho mỗi câu hỏi (22 lời gọi) và không cần biết câu trả lời nằm ở đâu; việc đọc toàn bộ các tệp liên quan đạt cùng 22/22 (6,717 token) trong 52 lời gọi, và chỉ dành cho một agent biết trước cần mở tệp nào.

### Độ chính xác của Mirabase trên LoCoMo so với MemOS và Mem0 thế nào?

Trong khung đánh giá EverOS, trên 1,540 câu hỏi LoCoMo với cùng một mô hình trả lời cho mọi hệ thống, Mirabase đạt 82.21%, cao hơn mức 80.76% của MemOS và 64.20% của Mem0 được công bố trong bài báo EverMemOS (arXiv 2601.02163, Bảng 1).

| Hệ thống (LoCoMo, 1,540 câu hỏi) | Độ chính xác | Do ai chạy |
| --- | --- | --- |
| **Mirabase** (API v1) | 82.21% | Mirabase, 2026-09 |
| MemOS | 80.76% | Bài báo EverMemOS (arXiv 2601.02163, Bảng 1) |
| Mem0 | 64.20% | Bài báo EverMemOS (arXiv 2601.02163, Bảng 1) |

Cả ba đều chạy trong khung đánh giá EverOS với cùng một mô hình trả lời, gpt-4.1-mini, và được chấm bởi gpt-4o-mini (đối với MemOS và Mem0, lấy trung bình với hai mô hình giám khảo bổ sung, như bài báo công bố). Mirabase đạt điểm của mình bằng API v1, thế hệ trước API `/v2` trong kho này, và dẫn đầu cả hai hệ thống dưới cùng một mô hình trả lời ([ghi chú phương pháp](../benchmarks.md#locomo-everos-framework)).

## Câu hỏi thường gặp

### Mirabase khác Mem0, Zep, Letta, Hindsight và OpenViking thế nào?

Mirabase giữ cả nguồn lẫn ký ức: một engine Apache-2.0 duy nhất nắm giữ tệp có quản lý phiên bản, cơ sở kiến thức, ký ức dài hạn và Context Compiler, nhờ đó mỗi ký ức đã trích xuất đều trích dẫn phiên bản tệp và câu mà nó xuất phát và đi theo tệp khi tệp thay đổi. [Bản so sánh tại mirabase.io/compare](https://mirabase.io/compare) kiểm tra bảy khả năng về tệp và ký ức dựa trên tài liệu công khai của từng nhà cung cấp (2026-11-26): truy cập tệp theo đường dẫn, lịch sử phiên bản và quay lui, nguồn gốc ký ức, nguồn gốc ở cấp phiên bản và đoạn trích, lan truyền thay đổi từ nguồn, quên kèm hoàn tác, và quyền có phạm vi. Mirabase hỗ trợ cả bảy; không hệ thống nào khác trong bản so sánh có hơn bốn khả năng được ghi đầy đủ trong tài liệu (OpenViking được kiểm tra vào 2026-12-22).

| Hệ thống | Khả năng được ghi đầy đủ trong tài liệu | So sánh trực tiếp |
| --- | --- | --- |
| **Mirabase** | **7 trên 7** | [So sánh đầy đủ](https://mirabase.io/compare) |
| OpenViking | 4 trên 7 | [Mirabase so với OpenViking](https://mirabase.io/compare/openviking) |
| Hindsight | 3 trên 7 | [Mirabase so với Hindsight](https://mirabase.io/compare/hindsight) |
| Zep | 2 trên 7 | [Mirabase so với Zep](https://mirabase.io/compare/zep) |
| Letta | 1 trên 7 | [Mirabase so với Letta](https://mirabase.io/compare/letta) |
| Mem0 | 0 trên 7 | [Mirabase so với Mem0](https://mirabase.io/compare/mem0) |

Giấy phép và những gì mỗi hệ thống mã nguồn mở lưu trữ: [docs/comparison.md](../comparison.md).

### Tôi có mang được dữ liệu từ Mem0, Zep, Letta, Hindsight hoặc một hệ thống ký ức khác sang không?

Có: một lệnh duy nhất, cho Mem0, Zep, Graphiti, Letta, Hindsight, MemOS, kho LangGraph và LangMem, Supermemory, Cognee và bản xuất của ChatGPT, Claude hoặc Open WebUI, và cho bất kỳ hệ thống nào khác ở định dạng JSON Lines có tài liệu. `npx @mirabase/migrate <source> <export>` đọc bản xuất trên đĩa của bạn, không bao giờ liên hệ với dịch vụ kia, in ra những gì nó sẽ ghi, và nhập dữ liệu khi bạn thêm `--apply`; chạy lại nó sẽ thêm những gì mới, sửa ký ức đã chỉnh sửa tại chỗ và không ghi gì hai lần ([cách chuyển dữ liệu](#migrate)).

### Mirabase thể hiện thế nào trong các bài benchmark?

Trên 1,540 câu hỏi LoCoMo, các gói ngữ cảnh của Mirabase dùng ít hơn 82% token đầu vào so với ngữ cảnh đầy đủ. Cài đặt, phương pháp và mọi kết quả nằm trong [Kết quả benchmark](#kết-quả-benchmark).

### Mirabase tốn bao nhiêu?

Engine Mirabase miễn phí: nó là mã nguồn mở theo Apache-2.0, và một bản triển khai tự lưu trữ không có hạn mức lưu trữ hay số lần ghi hằng tháng trừ khi bạn đặt một hạn mức. Mirabase Cloud có gói miễn phí với 1 GiB lưu trữ, 10,000 lần ghi và 10 triệu token mô hình mỗi tháng, và đăng ký không cần thẻ ([Giá](https://mirabase.io/pricing)).

### Tôi có tự lưu trữ Mirabase được không?

Có: toàn bộ engine nằm trong kho này theo Apache-2.0, và nó không gửi dữ liệu đo lường sử dụng. Chạy nó trong một container, với Docker Compose trên một máy, trên Kubernetes bằng chart Helm, hoặc trong tài khoản đám mây của chính bạn từ một mẫu, tất cả đều chạy cùng một engine ([Triển khai](#triển-khai), [Tự lưu trữ](../self-hosting.md)).

### Mirabase và Mirabase Cloud khác nhau thế nào?

Mirabase là engine mã nguồn mở; Mirabase Cloud là dịch vụ được lưu trữ tại [mirabase.io](https://mirabase.io) chạy cùng engine và API, nhờ đó mã của bạn chuyển giữa hai bên nguyên vẹn ([Mirabase Cloud](#mirabase-cloud), [các phiên bản](../editions.md)).

### Những agent và framework nào dùng được với Mirabase?

Mọi máy khách MCP và mọi máy khách HTTP. `npx @mirabase/mcp install` ghi cấu hình cho Claude Code, Codex, Cursor, Windsurf, VS Code, Claude Desktop và DeepSeek Harness; có SDK cho TypeScript, Python và Go, cùng tích hợp cho LangChain, LangGraph, LlamaIndex, CrewAI, Google ADK, Mastra, OpenAI Agents SDK và Vercel AI SDK ([Tích hợp](#tích-hợp)). · [Dùng Mirabase với công cụ của bạn](#mirabase-dùng-được-với-những-công-cụ-nào)

### Tôi nên biết gì trước khi chọn Mirabase?

Engine của riêng bạn không có hạn mức lưu trữ hay số lần ghi hằng tháng trừ khi bạn đặt một hạn mức, nhưng sao lưu, nâng cấp và mô hình ngôn ngữ của nó là việc của bạn; Mirabase Cloud vận hành những thứ đó thay bạn, và gói miễn phí của nó có hạn mức sẽ dừng công việc khi vượt hạn mức thay vì tính phí. Tệp chuyển vào và ra bằng xuất và nhập, hoặc bằng CLI khi chúng lớn hơn 16 MiB; ký ức và lịch sử phiên bản chưa chuyển được. Trước 1.0, một bản phát hành phụ có thể chứa thay đổi phá vỡ tương thích, và ngay cả một bản vá cũng có thể cần dừng engine để chuyển đổi dữ liệu; [nhật ký thay đổi](../../CHANGELOG.md) liệt kê cả hai. [Trước khi bạn chọn](../faq.md#before-you-choose) có chi tiết, kèm giới hạn, chi phí và nơi nội dung của bạn đi tới.

Thêm câu trả lời: [docs/faq.md](../faq.md) · [mirabase.io/faq](https://mirabase.io/faq).

## Triển khai

**Tôi có cần cài cơ sở dữ liệu hoặc chỉ mục vector không?** Không, với Docker, mẫu đám mây hoặc Mirabase Cloud. Cả hai cách cài đặt Docker đều khởi động các dịch vụ chúng cần; mẫu đám mây tạo một cơ sở dữ liệu được quản lý trong tài khoản đám mây của chính bạn và giữ vector trong đó trừ khi bạn thêm chỉ mục vector; [Mirabase Cloud](../editions.md) quản lý lưu trữ thay bạn. Trên Kubernetes, bạn kết nối cơ sở dữ liệu của riêng mình.

| Cách triển khai | Cơ sở dữ liệu chính | Tìm kiếm vector | Tệp gốc |
| --- | --- | --- | --- |
| [Một container](#chạy-trong-một-container-duy-nhất) hoặc [bản starter Compose](../../compose.quickstart.yml) | Bao gồm cục bộ | Tìm kiếm dày đặc chính xác trên các vector trong cơ sở dữ liệu chính, tối đa 50,000 đoạn cho mỗi phạm vi theo mặc định; thêm chỉ mục vector cho các triển khai lớn hơn | Volume cục bộ |
| [Compose đầy đủ một máy](../../docker-compose.yml) | Container cục bộ | Chỉ mục vector trên cùng máy chủ | Kho đối tượng cục bộ |
| [Tự lưu trữ trong tài khoản đám mây của bạn](../self-hosting.md#aws) | Một cơ sở dữ liệu được quản lý mà mẫu tạo ra | Cơ sở dữ liệu chính theo mặc định, hoặc một chỉ mục vector hiện có qua `VectorIndexUrl` | Lưu trữ đối tượng |
| [Kubernetes](../self-hosting.md#kubernetes) | Tự mang theo của bạn | Một chỉ mục vector theo mặc định, hoặc cơ sở dữ liệu chính với các giá trị tối thiểu | Kho đối tượng hoặc volume bền |

Cho production, hãy chạy stack một máy: engine cùng cơ sở dữ liệu, chỉ mục vector và kho đối tượng của nó, được cài đặt bằng một script duy nhất. Hãy giải phóng cổng 4010 trước. Dùng `docker stop -t 90 mirabase` cho container đơn hoặc `docker compose -f compose.quickstart.yml down` cho bản starter. Cả hai đều giữ volume dữ liệu. Từ một bản sao, hoặc từ thư mục `mirabase` bạn đã có (khi đó bỏ qua dòng đầu tiên):

```bash
git clone --branch v0.12.0 --depth 1 https://github.com/mirabase/mirabase.git && cd mirabase
./scripts/self-host.sh up
./scripts/self-host.sh models
eval "$(./scripts/self-host.sh client-env)"
mirabase web --open
```

1. `./scripts/self-host.sh up` tạo các bí mật, khởi động stack và lưu khóa gốc. Lần khởi động đầu tiên tải image engine và một mô hình embedding 610 MiB. Để có tên miền với HTTPS tự động, hãy đặt `MIRABASE_DOMAIN` trong `.env` trước lần `up` đầu tiên này (xem Production ở dưới).
2. `./scripts/self-host.sh models` cài đặt một mô hình cho ký ức và câu trả lời: xuất khóa của một nhà cung cấp (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, …) hoặc khởi động Ollama trước. Nó hỏi trước khi thay đổi bất cứ điều gì; tìm kiếm theo ý nghĩa hoạt động mà không cần nó.
3. `eval "$(./scripts/self-host.sh client-env)"` nạp địa chỉ API và khóa gốc vào shell này, cho CLI và các SDK. Khóa gốc làm được mọi thứ: hãy dùng shell này để quản lý Mirabase, và cấp cho mỗi agent khóa riêng của nó (xem Production ở dưới).
4. `mirabase web --open` phục vụ bảng điều khiển tại `http://127.0.0.1:4011` trên máy nơi bạn chạy nó và mở nó trong trình duyệt của bạn: tệp và phiên bản của chúng, ký ức và nguồn của chúng, những gì một agent nhận được cho một câu hỏi, các agent kèm Space và khóa của chúng, thành viên, các yêu cầu gần đây và hàng đợi xử lý. Hãy cài CLI trước: `brew tap mirabase/tap && brew trust --tap mirabase/tap && brew install mirabase/tap/mirabase` hoặc `npm install -g @mirabase/cli`. Khi engine nằm trên một máy chủ, hãy chạy nó trên máy tính của chính bạn với URL API của máy chủ và một khóa.

Đánh giá cục bộ trước? Bản starter trong [Bắt đầu nhanh](#bắt-đầu-nhanh) chỉ cần một lệnh. `./scripts/self-host.sh doctor` kiểm tra điều kiện tiên quyết, container và mô hình bất cứ lúc nào ([Tự lưu trữ](../self-hosting.md#docker-compose-one-machine)).

<details><summary>Production: tên miền với TLS, khóa, sao lưu và nâng cấp</summary>

- **Tên miền với chứng chỉ tự động:** trỏ tên tới máy này, mở cổng 80 và 443, và đặt `MIRABASE_DOMAIN` trong `.env` trước lần `up` đầu tiên; một proxy đi kèm sẽ lấy chứng chỉ ([cách làm](../self-hosting.md#docker-compose-one-machine)).
- **Một khóa cho mỗi agent:** không bao giờ đưa khóa gốc cho một agent; hãy cấp cho mỗi agent một khóa giới hạn trong các Space của nó ([docs/mcp.md](../mcp.md#give-the-agent-its-own-key), [Khóa](../self-hosting.md#keys)).
- **Sao lưu và nâng cấp:** `./scripts/self-host.sh backup` và `restore` (trên bản starter và stack một máy; trên Kubernetes `./scripts/self-host-k8s.sh`, trên AWS `./scripts/self-host-aws.sh`); để nâng cấp, hãy sao lưu, cập nhật bản sao và chạy `docker compose up -d --wait` ([Sao lưu](../self-hosting.md#backups), [Nâng cấp](../self-hosting.md#upgrading)).
- **Định cỡ và mở rộng:** [Định cỡ](../self-hosting.md#sizing), [Mở rộng](../self-hosting.md#scaling).

</details>

<details><summary>So sánh bốn lựa chọn triển khai: bản starter, một máy, Kubernetes, tài khoản đám mây của bạn</summary>

Cả bốn lựa chọn triển khai đều dùng cùng image và các bước chuyển đổi dữ liệu, chỉ khác nhau ở trình điều khiển và số bản sao. Trên một máy duy nhất, `./scripts/self-host.sh up` cài đặt và khởi động toàn bộ stack Docker Compose bằng một lệnh. Các tệp Compose, chart Helm và mẫu đám mây khởi động image engine đã công bố theo mặc định; bạn cũng có thể chạy một image [được build từ bản sao này](../self-hosting.md#build-the-image).

| | Bản starter | Một máy | Kubernetes | Tài khoản đám mây của bạn |
|---|---|---|---|---|
| Dành cho | Dùng thử và phát triển | Production trên một máy cho một nhóm hoặc một công cụ nội bộ | Một công ty có đội nền tảng | Một nhóm muốn tài khoản đám mây của riêng mình |
| Chạy | Engine, cơ sở dữ liệu và một mô hình embedding nhỏ; bản gốc trên volume cục bộ; tìm kiếm bên trong cơ sở dữ liệu | Engine, cơ sở dữ liệu, chỉ mục vector, kho đối tượng, proxy TLS tùy chọn | Các bản sao API và worker; cơ sở dữ liệu và lưu trữ được quản lý của bạn | Các dịch vụ container được quản lý, một cơ sở dữ liệu được quản lý, lưu trữ đối tượng, một bộ cân bằng tải |
| Bắt đầu | [Một lệnh, hoặc ba lệnh từ một bản sao](#bắt-đầu-nhanh) | [`./scripts/self-host.sh up`](../self-hosting.md#docker-compose-one-machine) (hoặc từng bước: `init`, `docker compose up -d --wait`, rồi `docker compose run --rm -T bootstrap`) | [Hai Secret, rồi `helm install`](../self-hosting.md#kubernetes) | [Triển khai stack, rồi ba nhiệm vụ một lần](../self-hosting.md#aws) |
| Mô hình | Một mô hình embedding cục bộ nhỏ; mô hình trả lời bạn chọn bằng `./scripts/setup-models.sh` | Một mô hình embedding cục bộ nhỏ; một mô hình trò chuyện bạn thêm bằng `./scripts/self-host.sh models` | Các điểm cuối bạn nêu trong `config` cho tìm kiếm ngữ nghĩa và ký ức, hoặc mô hình embedding đi kèm chart (`embeddings.enabled=true`) cho tìm kiếm ngữ nghĩa; tìm kiếm theo từ hoạt động trước đó | Các điểm cuối bạn nêu làm tham số stack cho tìm kiếm ngữ nghĩa và ký ức; tìm kiếm theo từ hoạt động trước đó |
| Mở rộng | Một tiến trình; tìm kiếm dày đặc chính xác tối đa 50,000 đoạn cho mỗi phạm vi tìm kiếm theo mặc định, và chỉ mục vector của stack một máy cho các phạm vi lớn hơn | Một máy; thêm tiến trình worker khi tải tăng | API và worker mở rộng độc lập | API và worker mở rộng độc lập, như trên Kubernetes; đặt `VectorIndexUrl` cho các phạm vi tìm kiếm trên 50,000 đoạn |
| Hướng dẫn | [Bản starter](../self-hosting.md#starter) | [Docker Compose](../self-hosting.md#docker-compose-one-machine) | [Kubernetes](../self-hosting.md#kubernetes) | [Tài khoản đám mây của bạn](../self-hosting.md#aws) |

</details>

<details><summary>Hỗ trợ nền tảng</summary>

| Nền tảng | Bản starter và Compose | Ghi chú |
|---|---|---|
| macOS, Apple silicon và Intel | Có | Docker Desktop, OrbStack hoặc Colima. CLI cài bằng Homebrew hoặc npm và được build cho cả hai. Bản starter và Compose được kiểm tra trên Apple silicon |
| Linux x86-64 và arm64 | Có | Image engine đa kiến trúc đã ký (amd64 và arm64) kèm SBOM. CI chạy bản bắt đầu nhanh trên x86-64 cho mọi thay đổi, và trên cả x86-64 lẫn arm64 cho mọi bản phát hành |
| Windows 11 | Qua WSL 2 | Được hỗ trợ qua WSL 2 với tích hợp Docker Desktop (hoặc PowerShell cho stack starter: [docs/configuration.md](../configuration.md#windows-without-wsl)) |
| Kubernetes 1.28 trở lên | Chart Helm | Chart Helm chính thức, được công bố dưới dạng tạo phẩm OCI với mọi bản phát hành. Với mọi thay đổi chart, CI cài nó lên một cụm Kubernetes, mở một tenant, ghi, tìm kiếm và nâng cấp, và xác thực các manifest dựa trên lược đồ Kubernetes 1.28. Chart cũng đã được xác minh trên một cụm thật |

</details>

## Mirabase Cloud

Mirabase Cloud chạy cùng engine và API dưới dạng dịch vụ được lưu trữ tại [mirabase.io](https://mirabase.io). Đăng nhập tại [console.mirabase.io](https://console.mirabase.io) bằng GitHub hoặc bằng mã gửi tới email của bạn, và tạo một khóa API; API nằm tại `https://api.mirabase.io`, và các máy khách MCP kết nối tới `https://api.mirabase.io/mcp`.

**Mirabase Cloud tốn bao nhiêu?** Gói miễn phí bao gồm 1 GiB lưu trữ, 10,000 lần ghi và 10 triệu token mô hình mỗi tháng, và đăng ký không cần thẻ: [Giá](https://mirabase.io/pricing).

<details><summary>Địa chỉ mặc định, dữ liệu đo lường và chuyển dữ liệu</summary>

- Các SDK, CLI và trình cài đặt MCP kết nối tới `https://api.mirabase.io` trừ khi bạn cấp cho chúng một địa chỉ khác.
- **Không hạn mức khi bạn tự lưu trữ.** Một bản triển khai tự lưu trữ không có hạn mức lưu trữ hay số lần ghi hằng tháng trừ khi bạn đặt một hạn mức, và engine không gửi dữ liệu đo lường sử dụng. [docs/editions.md](../editions.md) bao quát những khác biệt giữa tự lưu trữ và dịch vụ được lưu trữ.
- Mã chuyển giữa hai bên nguyên vẹn. Phiên bản mới nhất của mỗi tệp chuyển đi qua xuất và nhập Space, và phía đích xây dựng lại ký ức từ chúng bằng mô hình của chính nó ([cái gì chuyển đi và cái gì ở lại](../editions.md#moving-data-between-deployments)).

</details>

## Tích hợp

**Những công cụ và framework nào kết nối với Mirabase?** Agent lập trình kết nối qua MCP, ứng dụng dùng SDK TypeScript, Python hoặc Go, CLI gắn và đồng bộ một Space, và các bộ chuyển đổi bao quát các framework agent bằng TypeScript và Python.

<details><summary>Máy khách, SDK, framework và ví dụ</summary>

| Danh mục | Bao gồm |
| --- | --- |
| Máy khách agent | Máy chủ MCP tại `/mcp`; cấu hình và trình cài đặt cho Claude Code, Codex, Cursor, Windsurf, VS Code, Claude Desktop và DeepSeek Harness (từ 0.11.5) ([integrations/mcp](../../integrations/mcp/README.md)); một plugin agent với kỹ năng và hook ([mirabase/skills](https://github.com/mirabase/skills)) |
| SDK | TypeScript (`@mirabase/sdk`), Python (`mirabase`), Go, và một CLI Go gắn và đồng bộ một Space ([docs/sdks.md](../sdks.md#cli)) |
| Framework TypeScript | Vercel AI SDK, LangChain.js, LangGraph.js, OpenAI Agents SDK, Mastra |
| Framework Python | LangChain, LangGraph, LlamaIndex, OpenAI Agents SDK, CrewAI, Google ADK |
| Ví dụ | Trò chuyện với tệp của bạn, rà soát nhánh, ký ức theo từng người dùng, một trợ lý nghiên cứu, ký ức cho một agent lập trình ([ví dụ](../../examples/README.md)) |
| Mẫu Space | Một Space đã điền sẵn, một agent với khóa riêng và một câu trả lời đầu tiên, bằng một lệnh duy nhất: ký ức dự án cho agent lập trình, một bộ não thứ hai từ vault Obsidian, một nhóm agent với người rà soát ([templates/spaces](../../templates/spaces/README.md)) |

Xem [docs/sdks.md](../sdks.md) để build các SDK và CLI từ bản sao này, và [integrations/README.md](../../integrations/README.md) cho các bộ chuyển đổi framework.

</details>

<details><summary>Cài đặt CLI</summary>

CLI `mirabase` gắn và đồng bộ một Space, và `mirabase web` phục vụ bảng điều khiển trên máy của bạn ([docs/sdks.md](../sdks.md#cli)). `mirabase sync` và một lần gắn ghi vào một nhánh để rà soát: hãy hợp nhất nó bằng `mirabase branch merge` để công bố các thay đổi lên main và tìm kiếm của nó. Cài CLI bằng Homebrew hoặc npm, trên macOS và Linux:

```bash
brew tap mirabase/tap && brew trust --tap mirabase/tap && brew install mirabase/tap/mirabase
npm install -g @mirabase/cli
```

Hoặc tải kho lưu trữ cho nền tảng của bạn từ [trang bản phát hành GitHub](https://github.com/mirabase/mirabase/releases).

</details>

## Mở rộng Mirabase

Mở rộng Mirabase qua API, máy chủ MCP, kỹ năng, luồng thay đổi và webhook, hoặc một plugin: một nhà cung cấp mô hình, một trình phân tích tệp hoặc một hook xử lý. Để làm việc trên chính mã, hoặc để thêm một kỹ năng, một nhà cung cấp mô hình, một công cụ MCP, một trình phân tích tệp hay một hook xử lý, hãy bắt đầu với [docs/develop.md](../develop.md).

<details><summary>Các điểm mở rộng và công thức</summary>

Mirabase có thể được mở rộng qua HTTP API (`/v2`, được mô tả bởi `GET /v2/openapi.yaml` và, cho agent, `GET /llms.txt`), máy chủ MCP (`/mcp`, với các bộ công cụ và một bề mặt nhỏ hơn tại `/mcp/lean`), kỹ năng lưu trong một Space, plugin Claude Code ([mirabase/skills](https://github.com/mirabase/skills), được cài đặt trong [docs/mcp.md](../mcp.md#claude-code)), luồng thay đổi và webhook, plugin nhà cung cấp mô hình ([docs/providers.md](../providers.md)), và các plugin thêm trình phân tích tệp cùng hook xử lý. [docs/architecture.md](../architecture.md#extending-mirabase) có các công thức, các giao diện được hỗ trợ và ranh giới của chúng.

</details>

## Lộ trình và yêu cầu tính năng

[Tổng quan kỹ thuật](https://mirabase.io/roadmap/overview) ánh xạ mỗi thành phần tới mã của nó, hướng dẫn của nó và những gì được lên kế hoạch cho nó. Hãy cho chúng tôi biết nên xây dựng điều gì tiếp theo. Lộ trình công khai tại [mirabase.io/roadmap](https://mirabase.io/roadmap) cho thấy những gì đang tiến hành và những gì được lên kế hoạch. Hãy bình chọn hoặc bắt đầu một ý tưởng trong [Discussions > Ideas](https://github.com/mirabase/mirabase/discussions/categories/ideas). [docs/roadmap.md](../roadmap.md) liệt kê các hướng đã được quyết định.

<details><summary>Yêu cầu một tính năng hoặc đề xuất một thay đổi</summary>

- **Yêu cầu một tính năng:** mở một [yêu cầu tính năng](https://github.com/mirabase/mirabase/issues/new?template=feature_request.yml). Hãy mô tả vấn đề bạn đang cố giải quyết trước, rồi điều bạn muốn Mirabase làm.
- **Vẫn là một câu hỏi mở?** Hãy bắt đầu một cuộc thảo luận trong [Ideas](https://github.com/mirabase/mirabase/discussions/categories/ideas).
- Các thay đổi đối với API công khai hoặc mô hình dữ liệu đi qua quy trình `rfc` trong [GOVERNANCE.md](../../.github/GOVERNANCE.md).

</details>

## Đóng góp

Bất kỳ ai cũng có thể mở một issue, không cần hỏi trước: [báo một lỗi](https://github.com/mirabase/mirabase/issues/new?template=bug_report.yml), [yêu cầu một tính năng](https://github.com/mirabase/mirabase/issues/new?template=feature_request.yml), [đề nghị chúng tôi kết nối một công cụ](https://github.com/mirabase/mirabase/issues/new?template=integration_request.yml), [chia sẻ một trường hợp sử dụng](https://github.com/mirabase/mirabase/issues/new?template=use_case.yml), [chỉ ra tài liệu chưa rõ](https://github.com/mirabase/mirabase/issues/new?template=documentation.yml) hoặc [mở một issue trống](https://github.com/mirabase/mirabase/issues/new?template=BLANK_ISSUE).

Các pull request được chào đón: hãy chọn một nhiệm vụ từ [Bắt đầu tại đây](https://github.com/mirabase/mirabase/issues/151) hoặc mang theo bản sửa của riêng bạn, và xem [CONTRIBUTING.md](../../CONTRIBUTING.md) cho các bước.

<details><summary>Đóng góp được rà soát thế nào, và bắt đầu từ đâu</summary>

Một người bảo trì squash-merge mọi pull request đã được phê duyệt vào `main`, commit giữ bạn là tác giả, và ghi chú phát hành của phiên bản tiếp theo liệt kê bạn ([nó tới main thế nào](../../CONTRIBUTING.md#how-approved-pull-requests-reach-main)). Hãy đọc [CONTRIBUTING.md](../../CONTRIBUTING.md) để biết [nơi cần giúp đỡ nhất](../../CONTRIBUTING.md#where-help-is-most-wanted), những gì chúng tôi không chấp nhận, cài đặt, các kiểm tra cần chạy, và cách các thay đổi được rà soát; [triage.md](../community/triage.md) cho biết issue và pull request nhận được câu trả lời nhanh thế nào. Nếu bạn dùng Claude Code hoặc Codex, nó đọc [AGENTS.md](../../AGENTS.md): hãy cho nó biết bạn muốn xây dựng điều gì, và nó bắt đầu với bố cục, lệnh và quy tắc của kho này.

</details>

## Cộng đồng

- Câu hỏi, ý tưởng và khoe thành quả: [Discussions](https://github.com/mirabase/mirabase/discussions)
- Lỗi và yêu cầu tính năng: [Issues](https://github.com/mirabase/mirabase/issues)
- Báo cáo bảo mật: [SECURITY.md](../../SECURITY.md), không bao giờ là một issue công khai; nội dung đã lưu có thể làm gì với một agent: [docs/security-model.md](../security-model.md)
- Token thiết kế, thành phần và hướng dẫn phong cách của mirabase.io và bảng điều khiển: [mirabase/design-system](https://github.com/mirabase/design-system)
- Đóng góp: [CONTRIBUTING.md](../../CONTRIBUTING.md) · [Quy tắc ứng xử](../../.github/CODE_OF_CONDUCT.md) · [Quản trị](../../.github/GOVERNANCE.md)
- Hãy gắn sao cho kho để giúp thêm nhiều nhà phát triển tìm thấy Mirabase

<a href="https://star-history.com/#mirabase/mirabase&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=mirabase/mirabase&type=Date&theme=dark">
    <img alt="Lịch sử sao của mirabase/mirabase: sao GitHub theo thời gian" src="https://api.star-history.com/svg?repos=mirabase/mirabase&type=Date" width="600">
  </picture>
</a>

## Giấy phép

[Giấy phép Apache 2.0](../../LICENSE). Xem thêm [NOTICE](../../NOTICE). Giấy phép không bao quát tên và logo Mirabase: xem [TRADEMARKS.md](../../.github/TRADEMARKS.md).
