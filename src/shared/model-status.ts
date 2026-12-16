/** User-facing causes shared by action errors and the persisted run status. */
export function managedPauseMessage(code: string): string | null {
  if (/AUTH_REQUIRED/.test(code)) return 'Vui lòng đăng nhập tài khoản FindLink để bắt đầu.';
  if (/INVITE_REQUIRED|INVITE_INVALID/.test(code)) return 'Mã mời hoặc mã khôi phục chưa đúng. Hãy kiểm tra lại với FindLink.';
  if (/WEEKLY_CREDITS_EXHAUSTED/.test(code)) return 'Hết credits! Bạn đã dùng hết credits trong tuần này';
  if (/WEEKLY_CREDITS_HELD/.test(code)) return 'Hệ thống đang tính nốt số credits của lượt vừa chạy. Chờ vài giây rồi thử lại nhé.';
  if (/TRIAL_EXPIRED|TRIAL_EXHAUSTED|TRIAL_REVOKED/.test(code)) return 'Gói dùng thử đã hết. Bạn vẫn xem và tải Excel các bài cũ bình thường.';
  if (/TRIAL_CREDITS_HELD/.test(code)) return 'Hệ thống đang tính nốt số credits dùng thử. Chờ vài giây rồi thử lại nhé.';
  if (/MODEL_USAGE_UNKNOWN/.test(code)) return 'Đang kiểm tra lại số credits của lượt vừa rồi. Các bài đã tìm vẫn được giữ an toàn.';
  if (/TRIAL_FUNDING_PAUSED/.test(code)) return 'Chương trình dùng thử đang tạm dừng.';
  if (/TRIAL_REVIEW_REQUIRED|TRIAL_ALREADY_CLAIMED|TRIAL_DEVICE_MISMATCH/.test(code)) return 'Tài khoản dùng thử cần FindLink xác nhận lại. Nhắn cho hỗ trợ để được mở nhanh nhé.';
  if (/TRIAL_PROJECT_LIMIT|PROJECT_LIMIT_REACHED/.test(code)) return 'Đã đạt số lượng project tối đa của gói hiện tại.';
  if (/SUBSCRIPTION_REQUIRED|ENTITLEMENT_REVOKED/.test(code)) return 'Tài khoản chưa có gói hoạt động hoặc đã hết hạn. Bạn vẫn xem và tải các bài cũ bình thường.';
  if (/RUN_LEASE_BUSY/.test(code)) return 'Tài khoản này đang chạy tìm bài ở một máy tính khác. Hãy dừng bên kia trước rồi thử lại.';
  if (/RUN_LEASE_|ENTITLEMENT_UNAVAILABLE|BACKEND_UNAVAILABLE/.test(code)) return 'Chưa kết nối được với máy chủ FindLink. Kiểm tra lại mạng Internet rồi thử lại nhé.';
  if (/CHECKOUT_UNAVAILABLE/.test(code)) return 'Tính năng thanh toán đang tạm đóng.';
  if (/MODEL_ACCOUNT_KEY_REQUIRED/.test(code)) return 'Tài khoản đang chờ FindLink kích hoạt AI. Nhắn cho bộ phận hỗ trợ để mở ngay nhé.';
  if (/MODEL_NOT_AUTHORIZED/.test(code)) return 'Tính năng lọc bài AI đang tạm dừng. Bạn vẫn xem và tải các bài cũ bình thường.';
  if (/RATE_LIMITED/.test(code)) return 'Bạn bấm hơi nhanh rồi. Chờ một chút rồi thử lại nhé.';
  return null;
}

export function modelPauseMessage(code: string): string | null {
  const managed = managedPauseMessage(code);
  if (managed) return managed;
  if (/MODEL_NETWORK_USAGE_UNKNOWN/.test(code)) return 'Mạng vừa bị chập chờn khi lọc bài. Các bài đã tìm vẫn được lưu an toàn, bạn có thể bấm Tiếp tục.';
  if (/MODEL_CALL_LIMIT_REACHED/.test(code)) return 'Lượt cũ bị dừng do giới hạn của phiên bản trước. Bấm Tiếp tục để lọc nốt các bài đã lưu nhé.';
  if (/MODEL_GLOBAL_BUDGET_EXHAUSTED|MODEL_BUDGET_EXHAUSTED/.test(code)) return 'Hết credits! Bạn đã dùng hết credits trong tuần này';
  if (/MODEL_BUDGET_BUSY/.test(code)) return 'Hệ thống đang tính nốt số credits của phần vừa chạy. Chờ vài giây rồi bấm Tiếp tục nhé.';
  if (/MODEL_SPEND/.test(code)) return 'Có trục trặc nhỏ khi đọc dữ liệu credits. Hãy tắt app rồi mở lại nhé.';
  if (/MODEL_BILLING/.test(code)) return 'Hết credits! Bạn đã dùng hết credits trong tuần này';
  if (/MODEL_DAILY_QUOTA|MODEL_QUOTA|MODEL_HTTP_429/.test(code)) return 'Hệ thống AI đang hơi đông người dùng. Chờ 1–2 phút rồi bấm Tiếp tục nhé.';
  return null;
}
