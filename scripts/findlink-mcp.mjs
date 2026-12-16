#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import readline from 'node:readline';

const SERVER_INFO = { name: 'findlink-personal', version: '1.0.0' };
const SUPPORTED_PROTOCOLS = new Set(['2025-03-26', '2024-11-05']);

function descriptorPath() {
  if (process.env.FINDLINK_BRIDGE_FILE) return process.env.FINDLINK_BRIDGE_FILE;
  const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
  return join(appData, 'csd-desktop', 'local-bridge.json');
}

function readDescriptor() {
  const file = descriptorPath();
  if (!existsSync(file)) return null;
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (!data || typeof data.port !== 'number' || typeof data.token !== 'string' || !data.token) return null;
    return data;
  } catch {
    return null;
  }
}

async function callBridge(method, path, body) {
  const desc = readDescriptor();
  if (!desc) {
    return {
      ok: false,
      error: 'FINDLINK_NOT_RUNNING',
      message: 'FindLink hiện chưa được mở. Hãy mở ứng dụng FindLink bản personal, chọn project & chỉnh cấu hình (thời gian, số bài, mức lọc) rồi thử lại.',
    };
  }
  const url = `http://127.0.0.1:${desc.port}${path}`;
  try {
    const response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${desc.token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15000),
    });
    const text = await response.text();
    let parsed;
    try { parsed = text ? JSON.parse(text) : {}; }
    catch { parsed = { ok: false, error: 'BRIDGE_INVALID_RESPONSE', raw: text.slice(0, 300) }; }
    if (!response.ok && parsed.ok !== false) parsed = { ok: false, status: response.status, ...parsed };
    return parsed;
  } catch {
    return {
      ok: false,
      error: 'FINDLINK_UNREACHABLE',
      message: 'Không kết nối được tới FindLink trên máy (ứng dụng có thể vừa đóng). Hãy mở lại FindLink bản personal rồi gọi lại.',
    };
  }
}

const OPPORTUNITY_ENUM = ['DIRECT_NEED', 'LATENT_PROBLEM', 'PERSONAL_DESIRE', 'EXPERIENCE', 'DISCUSSION', 'INTEREST', 'CONTEXT'];

const PLAN_PROPERTIES = {
  queries: {
    type: 'array',
    minItems: 1,
    maxItems: 1000,
    description: 'Danh sách từ khóa tìm kiếm tiếng Việt (120–300+ cụm từ 2–5 từ tự nhiên, có thể là string hoặc object {text, family, platforms}).',
    items: {
      oneOf: [
        { type: 'string', minLength: 1, maxLength: 200 },
        {
          type: 'object',
          properties: {
            text: { type: 'string', minLength: 1, maxLength: 200 },
            family: { type: 'string', enum: ['REQUEST', 'EXPERIENCE', 'COMPARISON', 'PROBLEM', 'USE_CASE', 'BROAD'] },
            platforms: { type: 'array', items: { type: 'string', enum: ['facebook', 'threads'] }, minItems: 1, maxItems: 2 },
            priority: { type: 'integer', minimum: 1, maximum: 100, description: 'Độ ưu tiên Vòng 1 (1..100, càng cao càng chạy trước và vào nhóm Top Core Facebook).' },
          },
          required: ['text'],
        },
      ],
    },
  },
  prompt: { type: 'string', maxLength: 10000, description: 'Mô tả nhu cầu gốc đã chuẩn hóa của người dùng.' },
  brandContext: { type: 'string', maxLength: 10000, description: 'Bối cảnh thương hiệu / sản phẩm / mục đích bán hàng hoặc seeding (nếu có).' },
  topic: { type: 'string', maxLength: 300, description: 'Chủ đề cốt lõi ngắn gọn cho bộ lọc AI.' },
  audience: { type: 'array', items: { type: 'string' }, maxItems: 20, description: 'Đối tượng người viết mục tiêu.' },
  needs: { type: 'array', items: { type: 'string' }, maxItems: 20, description: 'Danh sách nhu cầu cụ thể cần nhận diện.' },
  participation_intents: { type: 'array', items: { type: 'string' }, maxItems: 20, description: 'Các tình huống có thể tham gia bình luận / bán hàng / seeding.' },
  research_intents: { type: 'array', items: { type: 'string' }, maxItems: 20, description: 'Các tín hiệu nghiên cứu thị trường / trải nghiệm đáng giữ.' },
  inclusions: { type: 'array', items: { type: 'string' }, maxItems: 20, description: 'Điều kiện GIỮ bài (ưu tiên cao nhất khi chấm Bước 5).' },
  exclusions: { type: 'array', items: { type: 'string' }, maxItems: 20, description: 'Điều kiện LOẠI bài (quảng cáo/rao bán của bên khác, lạc đề...).' },
  required_geographies: { type: 'array', items: { type: 'string' }, maxItems: 20, description: 'Địa bàn bắt buộc (chỉ điền nếu người dùng yêu cầu cứng).' },
  preferred_geographies: { type: 'array', items: { type: 'string' }, maxItems: 20, description: 'Địa bàn ưu tiên mềm.' },
  assumptions: { type: 'array', items: { type: 'string' }, maxItems: 20, description: 'Ghi chú giả định của kế hoạch.' },
  ranking: {
    type: 'object',
    description: 'Cấu hình xếp hạng 4 tầng từ 8 trục bằng chứng AI (0 tốn thêm token).',
    properties: {
      tier1Opportunities: { type: 'array', items: { type: 'string', enum: OPPORTUNITY_ENUM } },
      tier2Opportunities: { type: 'array', items: { type: 'string', enum: OPPORTUNITY_ENUM } },
      opportunityBonuses: { type: 'object', additionalProperties: { type: 'number', minimum: -30, maximum: 30 } },
      separateAdjacent: { type: 'boolean', description: 'Tách bài topic=ADJACENT xuống Tầng 4 riêng (mặc định true).' },
      preferCurrentTime: { type: 'boolean', description: 'Ưu tiên bài CURRENT/UNBOUNDED lên trên PAST mà không xóa bài PAST (mặc định true).' },
      preferConsumerActor: { type: 'boolean', description: 'Ưu tiên CONSUMER/PROXY lên trên PROVIDER tự nhiên mà không xóa bài (mặc định true).' },
      notes: { type: 'string', maxLength: 600, description: 'Giải thích ngắn chiến lược xếp hạng.' },
    },
  },
  localPrefilter: {
    type: 'object',
    description: 'Bộ lọc thô cục bộ 0 đồng chạy TRƯỚC rawCap và AI để chặn bài rác rõ ràng (ví dụ BĐS hẻm ô tô, sổ hồng riêng) và ép từ neo trên Threads.',
    properties: {
      excludeTerms: { type: 'array', items: { type: 'string', maxLength: 120 }, maxItems: 100 },
      requireAnyTerms: { type: 'array', items: { type: 'string', maxLength: 120 }, maxItems: 100 },
      requireAnyTermsByPlatform: {
        type: 'object',
        properties: {
          facebook: { type: 'array', items: { type: 'string', maxLength: 120 }, maxItems: 100 },
          threads: { type: 'array', items: { type: 'string', maxLength: 120 }, maxItems: 100 },
        },
        additionalProperties: false,
      },
      exemptIfContains: { type: 'array', items: { type: 'string', maxLength: 120 }, maxItems: 50 },
    },
    additionalProperties: false,
  },
  distribution: {
    type: 'object',
    description: 'Chính sách phân phối từ khóa cho nhiều tài khoản (mặc định Facebook: Top 40 Core chạy chung + chia sharding phần còn lại; Threads: sharding).',
    properties: {
      mode: { type: 'string', enum: ['CORE_SHARED_SHARDED', 'DUPLICATE_ALL', 'SHARD_ALL'] },
      facebookCoreSharedCount: { type: 'integer', minimum: 0, maximum: 1000 },
    },
    additionalProperties: false,
  },
  platforms: {
    type: 'array',
    items: { type: 'string', enum: ['facebook', 'threads'] },
    minItems: 1,
    maxItems: 2,
    description: 'Tùy chọn giới hạn nền tảng thu thập; bỏ trống để tự chạy trên TẤT CẢ tài khoản đã đăng nhập.',
  },
  sourceClient: { type: 'string', maxLength: 80, description: 'Tên AI Desktop gọi tool (ví dụ: antigravity, claude-desktop).' },
};

const TOOLS = [
  {
    name: 'findlink_get_context',
    description: 'Đọc cấu hình hiện tại đang mở trên FindLink (project, khoảng thời gian timeRange, mức lọc filterMode, mục tiêu số bài, rawCap, tài khoản Facebook/Threads đã đăng nhập và trạng thái chạy). Luôn gọi đầu tiên khi người dùng kích hoạt /findlink.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'findlink_start_crawl',
    description: 'Nạp toàn bộ bộ từ khóa, tiêu chí lọc (current_criteria) và cấu hình xếp hạng 4 tầng vào FindLink đang mở và BẮT ĐẦU THU THẬP NGAY. CHỈ gọi sau khi người dùng xác nhận hotkey "OK".',
    inputSchema: { type: 'object', properties: PLAN_PROPERTIES, required: ['queries'], additionalProperties: false },
  },
  {
    name: 'findlink_preview_plan',
    description: 'Chỉ nạp bộ từ khóa, tiêu chí lọc và cấu hình xếp hạng vào FindLink để xem trước trên UI mà CHƯA bắt đầu thu thập.',
    inputSchema: { type: 'object', properties: PLAN_PROPERTIES, required: ['queries'], additionalProperties: false },
  },
];

function buildFindlinkPromptText(request) {
  return `Bạn đang vận hành quy trình /findlink cho FindLink (bản personal) thay thế Bước 1 + Bước 2.

Yêu cầu từ người dùng:
"""
${request || '(Người dùng chưa nhập mô tả — hãy hỏi nhanh họ muốn tìm bài viết về chủ đề gì)'}
"""

QUY TRÌNH BẮT BUỘC (2 PHA — TUYỆT ĐỐI KHÔNG TỰ CHẠY KHI CHƯA CÓ HOTKEY "OK"):

### PHA 1 — ĐỌC NGỮ CẢNH & LẬP KẾ HOẠCH TỐI ĐA SỨC MẠNH
1. Gọi ngay tool \`findlink_get_context\` để biết project đang mở, khoảng thời gian (\`timeRange\`), mức lọc (\`filterMode\`), số bài mục tiêu và các nền tảng đã đăng nhập.
2. Dựa trên yêu cầu của người dùng, hãy suy luận sâu như chuyên gia social listening Việt Nam để xây dựng:
   - **Bộ từ khóa khủng (120–300+ từ khóa ngắn 2–5 từ tiếng Việt tự nhiên, không trùng lặp)** chia thành 15–20 họ truy vấn:
     * Tên dòng sản phẩm / mẫu mã / phân khúc cụ thể (ĐƯỢC PHÉP bung hết các tên phổ biến tại Việt Nam!).
     * Câu hỏi mua / tìm nơi uy tín / xin địa chỉ / hỏi tầm giá / tài chính.
     * So sánh lựa chọn (A hay B, nên chọn...).
     * Tâm sự / mong muốn / dự định / gom tiền / lên đời.
     * Vấn đề / kinh nghiệm check hàng / lỗi thường gặp / hỏi trải nghiệm người dùng trước.
     * Tiếng lóng, viết tắt, cách nói tự nhiên trên Facebook & Threads.
   - **Toàn quyền biên soạn bộ tiêu chí lọc (\`current_criteria\`):**
     * \`topic\`, \`audience\`, \`needs\`, \`participation_intents\`, \`research_intents\`, \`inclusions\`, \`exclusions\` (chặn bài quảng cáo/rao bán trực tiếp của bên khác, lạc đề; VẪN GIỮ bài thảo luận tự nhiên hoặc bài cũ/cò viết tự nhiên có tiềm năng bình luận seeding).
   - **Cấu hình xếp hạng 4 tầng (\`ranking\`):**
     * Tận dụng 8 trục AI chấm sẵn: ưu tiên Tầng 1 (\`DIRECT_NEED\`), Tầng 2 (\`DISCUSSION\`/\`LATENT_PROBLEM\`/\`PERSONAL_DESIRE\`), Tầng 3 (Mở rộng/Seeding), luôn giữ \`separateAdjacent: true\` để tách bài \`ADJACENT\` xuống Tầng 4 riêng.
3. Trình bày gọn gàng cho người dùng xem:
   - Tóm tắt ngữ cảnh đang mở trên FindLink (Project, Mức lọc, Thời gian, Nền tảng sẵn sàng).
   - Tổng số từ khóa & danh sách chia theo từng nhóm.
   - Tóm tắt Tiêu chí giữ/loại & Chiến lược xếp hạng 4 tầng.
   - Kết thúc bằng dòng ngắn gọn: **"Bạn xem ổn chưa? Gõ \`OK\` để mình kích hoạt thu thập ngay trên FindLink (hoặc nhắn chỉnh sửa thêm/bớt)."**
4. **DỪNG HẲN LẠI. KHÔNG ĐƯỢC GỌI \`findlink_start_crawl\` Ở PHA NÀY.**

### PHA 2 — HOTKEY "OK"
- Ngay khi người dùng trả lời duy nhất từ **\`OK\`** (không phân biệt hoa/thường):
  1. Gọi ngay \`findlink_start_crawl\` với đầy đủ \`queries\`, \`prompt\`, \`topic\`, \`audience\`, \`needs\`, \`participation_intents\`, \`research_intents\`, \`inclusions\`, \`exclusions\`, \`ranking\`. Không truyền \`platforms\` trừ khi người dùng yêu cầu giới hạn cụ thể (mặc định chạy tất cả tài khoản đã đăng nhập).
  2. Báo lại ngắn gọn: mã lượt chạy (\`runId\`), tổng số từ khóa đã nạp, mức lọc, thời gian, nền tảng đang chạy — rồi **KẾT THÚC NHIỆM VỤ** (người dùng sẽ tự theo dõi & dừng trực tiếp trên FindLink).`;
}

const PROMPTS = [
  {
    name: 'findlink',
    description: 'Phân tích nhu cầu, sinh bộ từ khóa khủng + tiêu chí lọc + xếp hạng 4 tầng và kích hoạt FindLink khi người dùng gõ hotkey "OK".',
    arguments: [
      { name: 'request', description: 'Mô tả nhu cầu tìm kiếm bài viết Facebook/Threads', required: true },
    ],
  },
];

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function sendResult(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
  if (id === undefined) return;

  try {
    if (method === 'initialize') {
      const requested = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOLS.has(requested) ? requested : '2025-03-26';
      sendResult(id, {
        protocolVersion,
        capabilities: { tools: {}, prompts: {} },
        serverInfo: SERVER_INFO,
      });
      return;
    }
    if (method === 'ping') {
      sendResult(id, {});
      return;
    }
    if (method === 'tools/list') {
      sendResult(id, { tools: TOOLS });
      return;
    }
    if (method === 'prompts/list') {
      sendResult(id, { prompts: PROMPTS });
      return;
    }
    if (method === 'prompts/get') {
      if (params?.name !== 'findlink') {
        sendError(id, -32602, `Unknown prompt: ${String(params?.name ?? '')}`);
        return;
      }
      const reqText = typeof params?.arguments?.request === 'string' ? params.arguments.request : '';
      sendResult(id, {
        description: PROMPTS[0].description,
        messages: [
          {
            role: 'user',
            content: { type: 'text', text: buildFindlinkPromptText(reqText) },
          },
        ],
      });
      return;
    }
    if (method === 'tools/call') {
      const name = params?.name;
      const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      let result;
      if (name === 'findlink_get_context') {
        result = await callBridge('GET', '/local/context');
      } else if (name === 'findlink_start_crawl') {
        result = await callBridge('POST', '/local/start', args);
      } else if (name === 'findlink_preview_plan') {
        result = await callBridge('POST', '/local/plan', args);
      } else {
        sendError(id, -32602, `Unknown tool: ${String(name ?? '')}`);
        return;
      }
      sendResult(id, {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        isError: result?.ok === false,
      });
      return;
    }
    sendError(id, -32601, `Method not found: ${String(method ?? '')}`);
  } catch (error) {
    sendError(id, -32603, error instanceof Error ? error.message : 'Internal MCP error');
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try { parsed = JSON.parse(trimmed); }
  catch { sendError(null, -32700, 'Parse error'); return; }
  void handleRequest(parsed);
});
