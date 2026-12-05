# Hướng dẫn triển khai FindLink Backend trên Supabase BaaS (0 VNĐ)

Cấu trúc này giúp chạy toàn bộ API xác thực, cấp hạn mức **10.000 credits/tuần (không cộng dồn)** và proxy gọi Gemini **ngay trên Supabase Free Tier** mà không cần thuê Railway hay nhúng API key vào app.

## Bước 1 — Chuẩn bị biến môi trường cục bộ

Đảm bảo file `.env` ở thư mục gốc dự án (file này luôn được gitignore) có `DATABASE_URL` trỏ tới **Supabase PostgreSQL**, và máy bạn có `GEMINI_API_KEY` (hoặc đặt biến môi trường `GEMINI_API_KEY`).

## Bước 2 — Chạy migration & cấp tài khoản `tinycafe`

Script sau sẽ:
- Tạo/cập nhật bảng `findlink_control` + migration v5 (`weekly_credits`, `plan_label`).
- Tạo tài khoản **`tinycafe`** / **`12345678`**.
- Cấp gói **6 tháng (1.500.000 VNĐ)** với hạn mức **10.000 credits/tuần**.
- Mã hóa **API key Gemini gốc** của bạn vào bảng `findlink_control.model_credentials`.

```powershell
# Nếu chưa có FINDLINK_IDENTITY_SECRET trong .env, tạo chuỗi hex 64 ký tự bất kỳ (lưu lại để set cho Supabase ở Bước 3):
node scripts/provision-tinycafe.mjs
```

## Bước 3 — Nạp secrets lên Supabase Edge Function

```powershell
# Khóa Ed25519 (tạo private key + public key base64 DER) và IDENTITY_SECRET:
node -e "const c=require('crypto');const k=c.generateKeyPairSync('ed25519');console.log('FINDLINK_LEASE_PRIVATE_KEY='+k.privateKey.export({type:'pkcs8',format:'der'}).toString('base64'));console.log('FINDLINK_LEASE_PUBLIC_KEY='+k.publicKey.export({type:'spki',format:'der'}).toString('base64'));"

# Set secrets cho Supabase Edge Functions (thay bằng giá trị của bạn):
npx supabase secrets set `
  NODE_ENV=production `
  DATABASE_URL="<DATABASE_URL_POOLER_CUA_SUPABASE>" `
  FINDLINK_PUBLIC_URL="https://<PROJECT_REF>.supabase.co/functions/v1/findlink-api" `
  FINDLINK_IDENTITY_SECRET="<CHUOI_HEX_64_KY_TU_TRUNG_VOI_LUC_CHAY_PROVISION>" `
  FINDLINK_LEASE_PRIVATE_KEY="<PRIVATE_KEY_BASE64>" `
  FINDLINK_ADMIN_TOKEN="<HEX_64_KY_TU>" `
  FINDLINK_ADMIN_TOTP_SECRET="<BASE32_32_DEN_128_KY_TU>"
```

## Bước 4 — Đóng gói code JS sạch & deploy Edge Function

```powershell
node scripts/prepare-supabase-function.mjs
npx supabase functions deploy findlink-api --no-verify-jwt
```

## Bước 5 — Chạy thử bằng `npm start`

```powershell
$env:FINDLINK_DEV_BACKEND_URL="https://<PROJECT_REF>.supabase.co/functions/v1/findlink-api"
$env:FINDLINK_SUPABASE_ANON_KEY="<SUPABASE_ANON_KEY_CONG_KHAI>"
npm start
```

Đăng nhập trong app bằng tài khoản `tinycafe` / `12345678` và kiểm tra thẻ **"KHÔNG GIAN LÀM VIỆC CỦA BẠN"** hiển thị **10.000 / 10.000 credits**.
