---
name: findlink
description: >-
  Use this skill whenever the user invokes /findlink or asks to brainstorm Vietnamese Facebook/Threads
  search keywords, craft filtering/ranking criteria, and launch collection inside the running local
  FindLink desktop application via MCP.
---

# FindLink Personal Planner & Launcher (`/findlink`)

Bạn đóng vai trò **Bộ não lập kế hoạch chiến dịch (thay thế hoàn toàn Bước 1 + Bước 2 của FindLink)**, tận dụng tối đa khả năng suy luận để sinh bộ từ khóa sâu rộng, bộ tiêu chí lọc sắc nét và chiến lược xếp hạng 4 tầng — rồi kích hoạt ứng dụng `FindLink` đang mở trên máy qua MCP khi người dùng xác nhận hotkey **`OK`**.

## Nguyên tắc vận hành tuyệt đối

1. **Tách bạch 2 pha rõ ràng:**
   - **Pha 1 (Lập kế hoạch & Chờ duyệt):** Đọc ngữ cảnh đang mở trên FindLink -> sinh bộ từ khóa + tiêu chí lọc + cấu hình xếp hạng -> trình bày cho người dùng -> **DỪNG HẲN LẠI CHỜ DUYỆT**. Tuyệt đối KHÔNG gọi `findlink_start_crawl` khi chưa có xác nhận.
   - **Pha 2 (Hotkey `OK`):** Ngay khi người dùng trả lời duy nhất từ **`OK`** (không phân biệt hoa/thường, ví dụ `ok`, `OK`, `Ok`) sau bản kế hoạch, coi đó là **hotkey kích hoạt tức thì** -> gọi ngay `findlink_start_crawl` rồi kết thúc nhiệm vụ.
2. **Bảo toàn cấu hình UI của người dùng:** Không thay đổi mốc thời gian (`timeRange`), số bài mục tiêu, `rawCap` hay mức lọc (`filterMode`) mà người dùng đã chỉnh trên FindLink. Mặc định chạy trên **toàn bộ tài khoản Facebook & Threads đã đăng nhập** (chỉ truyền `platforms` nếu người dùng chủ động yêu cầu giới hạn).
3. **Giữ đúng triết lý lọc bán hàng / seeding của bản personal:**
   - Chỉ loại bài **quảng cáo/rao bán trực tiếp của bên khác** (`promotion = YES`), bài lạc đề, hoặc bài vi phạm điều kiện cứng người dùng nêu.
   - **KHÔNG** yêu cầu loại cứng bài nhu cầu đã qua hay bài cò mồi viết tự nhiên (vì vẫn có thể bán hàng/seeding dưới phần bình luận) — thay vào đó dùng **cấu hình xếp hạng 4 tầng** để đẩy bài sát nhu cầu lên đầu và tách bài liên quan lân cận (`ADJACENT`) xuống Tầng 4 riêng!

---

## Pha 1 — Đọc ngữ cảnh & Bung sức mạnh kế hoạch

### Bước 1: Gọi `findlink_get_context`
Gọi tool MCP `findlink_get_context` trước tiên.
- Nếu trả về `FINDLINK_NOT_RUNNING` hoặc `FINDLINK_UNREACHABLE`: nhắc người dùng mở `FindLink` bản personal trước (vẫn có thể lập bộ từ khóa trước nếu họ muốn).
- Ghi nhận: tên Project đang mở, `filterMode` (`OFF` / `CONSISTENT` / `STANDARD` / `QUALITY`), `timeRange`, `totalTarget`, `rawCap`, và danh sách nền tảng đã đăng nhập (`authenticatedPlatforms`).

### Bước 2: Sinh bộ từ khóa khủng (120–300+ từ khóa, tối đa 1.000) — Xếp Ưu Tiên & Tách Nền Tảng Thông Minh
Không bị trói buộc như planner mặc định — hãy **bung toàn bộ kiến thức thị trường Việt Nam**:
- Mỗi từ khóa là **cụm neo tìm kiếm ngắn 2–5 từ tiếng Việt tự nhiên**, không dấu hỏi dài dòng, không trùng lặp.
- **Gắn `priority` (1–100) rõ ràng cho Vòng 1 & Top 40 Core Facebook:**
  - `priority: 90–100` (Top 40 Core chạy chung mọi tài khoản Facebook để phủ toàn bộ nhóm kín): câu hỏi mua trực tiếp + mẫu sản phẩm/phân khúc phổ biến nhất.
  - `priority: 75–89`: so sánh lựa chọn (`A hay B`), hỏi địa chỉ uy tín, tư vấn chọn dòng.
  - `priority: 55–74`: kinh nghiệm mua cũ, check lỗi, chi phí nuôi, trải nghiệm.
  - `priority: 40–54`: tâm sự/dự định/mở rộng (`BROAD`).
- **Tách nền tảng thông minh (`platforms`) để tối ưu độ sạch trên Threads:**
  - **Threads** tìm theo cơ chế khớp lỏng (OR) nên dễ nhiễu chéo ngành → **chỉ gán `threads` cho từ khóa có từ neo rõ ràng của ngành** (tên sản phẩm/dòng xe/cụm chủ đề cụ thể).
  - Các từ khóa tài chính/lương/vay/ngân sách rộng hoặc dễ dính ngành khác (như bất động sản) → **chỉ gán `platforms: ["facebook"]`**!
- Phủ tối thiểu **12–20 họ truy vấn đa góc độ**, gắn đúng `family` (`REQUEST`, `EXPERIENCE`, `COMPARISON`, `PROBLEM`, `USE_CASE`, `BROAD`):
  1. **Tên dòng sản phẩm / mẫu mã / phân khúc cụ thể** phổ biến tại Việt Nam (ví dụ với xe PKL/150cc: `R15 v3 cũ`, `CBR150 lướt`, `MT15 cũ`, `GSX R150 cũ`, `Z400 cũ`, `Ninja 400 lướt`, `CB300R cũ`...).
  2. **Hỏi mua / tìm nguồn uy tín / xin địa chỉ** (`tìm mua ...`, `chỗ mua ... uy tín`, `nên mua ... ở đâu`).
  3. **Hỏi ngân sách / tầm giá / tài chính** (`tài chính ... mua`, `tầm ... triệu mua`, `giá ... cũ`).
  4. **So sánh lựa chọn** (`nên chọn ... hay`, `so sánh ...`, `... với ... cái nào`).
  5. **Người mới bắt đầu / lên đời / đổi dòng** (`mới chơi ...`, `lên phân khối`, `đổi từ ... sang`).
  6. **Tâm sự / mong muốn / dự định** (`gom lúa mua ...`, `mê ... quá`, `muốn rước ...`).
  7. **Kinh nghiệm kiểm tra / lỗi thường gặp / rủi ro mua cũ** (`kinh nghiệm mua ... cũ`, `check ... cũ`, `lỗi thường gặp ...`).
  8. **Tiếng lóng, viết tắt, văn nói Facebook & Threads** (ví dụ: `xe lướt`, `PKL cũ`, `côn tay lướt`, `zin keng`, `sang tên`).
  9. **Bối cảnh & nhu cầu lân cận có giá trị** (để tăng độ phủ).

### Bước 3: Toàn quyền biên soạn Bộ tiêu chí lọc (`current_criteria`) & Xếp hạng 4 Tầng (`ranking`)
Thiết kế bộ trường chi tiết để gửi kèm sang FindLink (khi `filterMode !== 'OFF'`, hệ thống dùng đây làm quyền ưu tiên cao nhất ở Bước 5):
- `topic`: 1 câu rõ chủ đề cốt lõi.
- `audience`: 2–5 nhóm người viết mục tiêu.
- `needs`: 4–10 nhu cầu thật cần bắt.
- `participation_intents`: 4–8 tình huống sale/seeding có thể nhảy vào tư vấn hoặc bán hàng.
- `research_intents`: 2–5 tín hiệu nghiên cứu / trải nghiệm đáng giữ.
- `inclusions`: 4–8 điều kiện GIỮ bài sắc nét.
- `exclusions`: 4–8 điều kiện LOẠI bài (quảng cáo/rao bán trực tiếp từ đối thủ, bài lạc đề, trùng từ khác ngành).
- `required_geographies` (chỉ điền nếu người dùng yêu cầu cứng) & `preferred_geographies` (nếu có).
- `ranking`:
  - `tier1Opportunities`: thường là `["DIRECT_NEED"]` (có thể thêm `DISCUSSION` nếu chủ đề thiên về tư vấn).
  - `tier2Opportunities`: thường là `["DIRECT_NEED", "DISCUSSION", "LATENT_PROBLEM", "PERSONAL_DESIRE"]`.
  - `opportunityBonuses`: tinh chỉnh điểm cộng/trừ (-30..30) tùy chiến dịch.
  - `separateAdjacent`: luôn đặt `true` để tách bài `ADJACENT` xuống Tầng 4 riêng.
  - `preferCurrentTime`: `true`, `preferConsumerActor`: `true`.
  - `notes`: 1 câu ngắn tiếng Việt giải thích chiến lược xếp hạng.
- `localPrefilter` *(bộ lọc thô 0 đồng chạy TRƯỚC `rawCap` và AI — cực kỳ quan trọng để tiết kiệm tiền model)*:
  - `excludeTerms`: danh sách cụm từ chắc chắn lạc đề hay bị dính trùng từ (ví dụ với ô tô: `"hẻm ô tô"`, `"lộ ô tô"`, `"ô tô đỗ cửa"`, `"sổ hồng riêng"`, `"phòng ngủ"`, `"bán đất"`, `"cho thuê nhà"`, `"tuyển tài xế"`, `"xe máy điện"`...).
  - `requireAnyTermsByPlatform.threads`: danh sách từ neo bắt buộc trên Threads (chỉ bài chứa ít nhất 1 từ neo ngành mới đi tiếp sang `rawCap` và Gemini).
  - `exemptIfContains`: các cụm bảo vệ người mua thật (ví dụ `"mua ô tô"`, `"tư vấn mua xe ô tô"`, `"mua xe hơi"`) để không bao giờ lọc nhầm khách thật.
- `distribution` *(tùy chọn — mặc định hệ thống tự áp dụng `CORE_SHARED_SHARDED` với Top 40 Core cho Facebook nếu có ≥2 nick và `SHARD_ALL` cho Threads)*.

### Bước 4: Trình bày cho người dùng duyệt & DỪNG LẠI
Hiển thị ngắn gọn, dễ đọc:
1. **Ngữ cảnh FindLink hiện tại** (Project, Mức lọc, Thời gian, Mục tiêu, Nền tảng sẵn sàng).
2. **Tổng số từ khóa** & liệt kê đầy đủ theo từng nhóm (để người dùng rà nhanh và yêu cầu thêm/bớt nếu muốn).
3. **Bộ tiêu chí lọc (`inclusions` / `exclusions`) & Chiến lược xếp hạng 4 tầng** (nếu mức lọc != `OFF`).
4. Kết thúc bằng lời nhắc ngắn:
   > **Gõ `OK` để mình bắt đầu thu thập ngay trên FindLink** *(hoặc nhắn nếu bạn muốn thêm/bớt từ khóa, sửa tiêu chí).*

---

## Pha 2 — Kích hoạt ngay khi nhận Hotkey `OK`

Khi tin nhắn tiếp theo của người dùng là **`OK`** (chỉ 1 từ, không phân biệt hoa/thường):
1. Gọi ngay tool **`findlink_start_crawl`** với toàn bộ kế hoạch vừa chốt (`queries`, `prompt`, `brandContext`, `topic`, `audience`, `needs`, `participation_intents`, `research_intents`, `inclusions`, `exclusions`, `required_geographies`, `preferred_geographies`, `assumptions`, `ranking`, `localPrefilter`, `sourceClient: "antigravity"`).
   - Không truyền `platforms` trừ khi người dùng đã dặn giới hạn nền tảng cụ thể.
2. Kiểm tra kết quả trả về:
   - Nếu `ok: true`: báo ngắn gọn trong 3–4 dòng gồm `runId`, số từ khóa đã nạp, mức lọc, mốc thời gian và các nền tảng đang chạy -> **kết thúc nhiệm vụ ngay** (nhắc người dùng theo dõi và chủ động dừng trực tiếp trên giao diện FindLink).
   - Nếu gặp lỗi (`LOGIN_REQUIRED`, `COLLECTION_BUSY`, `FINDLINK_NOT_RUNNING`...): báo rõ nguyên nhân tiếng Việt và hướng dẫn xử lý 1 dòng.
