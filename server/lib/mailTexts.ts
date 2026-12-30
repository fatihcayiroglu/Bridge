// server/lib/mailTexts.ts — what Bridge writes to people by mail, in the ten languages of the client.
// `{name}` is the user name. Order of a mail: subject, what happened, words of the button, what else to know.
import { normalizeServerLocale } from './serverLocales';

export type MailKind = 'verify' | 'reset' | 'device' | 'address_taken' | 'address_changed' | 'password_changed' | 'password_removed' | 'two_factor_off' | 'passkey_added';
type Mail = readonly [subject: string, body: string, button: string, note: string];
interface Words { hello: string; time: string; ip: string; device: string; mails: Record<MailKind, Mail> }

const TEXTS: Record<string, Words> = {
  tr: { hello: 'Merhaba {name},', time: 'Zaman', ip: 'IP adresi', device: 'Cihaz', mails: {
    verify: ['E-posta adresini doğrula', 'Bu adresin sana ait olduğunu doğrulamak için düğmeye bas.', 'Adresi doğrula', 'Bağlantı 24 saat geçerlidir. Bunu sen istemediysen bu iletiyi yok sayabilirsin.'],
    reset: ['Şifre sıfırlama', 'Yeni bir şifre belirlemek için düğmeye bas.', 'Yeni şifre belirle', 'Bağlantı 1 saat geçerlidir ve bir kez kullanılabilir. Bunu sen istemediysen hiçbir şey yapmana gerek yok; şifren değişmedi.'],
    device: ['Yeni cihazdan giriş yapıldı', 'Hesabına daha önce görülmemiş bir cihazdan veya konumdan giriş yapıldı.', 'Hesabımı aç', 'Bu sen değilsen şifreni hemen değiştir ve Ayarlar › Güvenlik bölümünden diğer oturumları kapat.'],
    address_taken: ['E-posta adresin başka bir hesapta denendi', 'Biri bu adresi başka bir Bridge hesabına eklemeye çalıştı. Adres zaten senin hesabında doğrulanmış olduğu için eklenmedi.', 'Bridge’i aç', 'Bunu sen yaptıysan önce adresi diğer hesabından kaldır. Yapmadıysan bir şey yapmana gerek yok.'],
    address_changed: ['Kurtarma e-postan değiştirildi', 'Hesabının kurtarma adresi değiştirildi. Şifre sıfırlama bağlantıları artık bu adrese gönderilmeyecek.', 'Hesabımı aç', 'Bu sen değilsen şifreni hemen değiştir ve sunucu yöneticine haber ver.'],
    password_changed: ['Şifren değiştirildi', 'Hesabının şifresi sıfırlandı ve bütün oturumlar kapatıldı.', 'Hesabımı aç', 'Bu sen değilsen hemen yeni bir sıfırlama bağlantısı iste ve sunucu yöneticine haber ver.'],
    password_removed: ['Şifren kaldırıldı', 'Hesabına artık yalnızca geçiş anahtarlarınla giriş yapılıyor ve diğer bütün oturumlar kapatıldı.', 'Hesabımı aç', 'Bu sen değilsen giriş ekranındaki “Şifremi unuttum” ile hemen yeni bir şifre belirle.'],
    two_factor_off: ['İki adımlı doğrulama kapatıldı', 'Hesabında iki adımlı doğrulama kapatıldı. Artık giriş için yalnızca şifren veya bir geçiş anahtarı yeterli.', 'Hesabımı aç', 'Bu sen değilsen şifreni hemen değiştir ve doğrulamayı yeniden aç.'],
    passkey_added: ['Yeni bir geçiş anahtarı eklendi', 'Hesabına yeni bir geçiş anahtarı eklendi. Bu anahtarla şifre olmadan giriş yapılabilir.', 'Hesabımı aç', 'Bu sen değilsen Ayarlar › Güvenlik bölümünden anahtarı kaldır ve şifreni değiştir.'],
  } },
  en: { hello: 'Hello {name},', time: 'Time', ip: 'IP address', device: 'Device', mails: {
    verify: ['Verify your email address', 'Press the button to confirm that this address is yours.', 'Verify address', 'The link works for 24 hours. If you did not ask for this, you can ignore this message.'],
    reset: ['Reset your password', 'Press the button to set a new password.', 'Set a new password', 'The link works for 1 hour and only once. If you did not ask for this, there is nothing to do; your password has not changed.'],
    device: ['Sign-in from a new device', 'Somebody signed in to your account from a device or place not seen before.', 'Open my account', 'If this was not you, change your password now and end the other sessions under Settings › Security.'],
    address_taken: ['Your email address was tried on another account', 'Somebody tried to add this address to another Bridge account. It was not added, because it is already verified on yours.', 'Open Bridge', 'If this was you, first remove the address from the other account. If not, there is nothing to do.'],
    address_changed: ['Your recovery email was changed', 'The recovery address of your account was changed. Links to reset the password are no longer sent to this address.', 'Open my account', 'If this was not you, change your password now and tell the administrator of your server.'],
    password_changed: ['Your password was changed', 'The password of your account was reset and all sessions were ended.', 'Open my account', 'If this was not you, ask for a new reset link now and tell the administrator of your server.'],
    password_removed: ['Your password was removed', 'Your account can only be opened with your passkeys now, and all other sessions were ended.', 'Open my account', 'If this was not you, set a new password right away with “Forgot your password?” on the sign-in screen.'],
    two_factor_off: ['Two-step verification was turned off', 'Two-step verification was turned off for your account. A password or a passkey alone is now enough to sign in.', 'Open my account', 'If this was not you, change your password now and turn verification on again.'],
    passkey_added: ['A new passkey was added', 'A new passkey was added to your account. It can be used to sign in without a password.', 'Open my account', 'If this was not you, remove the passkey under Settings › Security and change your password.'],
  } },
  es: { hello: 'Hola, {name}:', time: 'Hora', ip: 'Dirección IP', device: 'Dispositivo', mails: {
    verify: ['Verifica tu correo electrónico', 'Pulsa el botón para confirmar que esta dirección es tuya.', 'Verificar dirección', 'El enlace es válido durante 24 horas. Si no lo has pedido, puedes ignorar este mensaje.'],
    reset: ['Restablecer la contraseña', 'Pulsa el botón para establecer una contraseña nueva.', 'Establecer contraseña', 'El enlace es válido durante 1 hora y solo una vez. Si no lo has pedido, no tienes que hacer nada; tu contraseña no ha cambiado.'],
    device: ['Inicio de sesión desde un dispositivo nuevo', 'Se ha iniciado sesión en tu cuenta desde un dispositivo o lugar no visto antes.', 'Abrir mi cuenta', 'Si no has sido tú, cambia la contraseña ahora y cierra las demás sesiones en Ajustes › Seguridad.'],
    address_taken: ['Han probado tu correo en otra cuenta', 'Alguien ha intentado añadir esta dirección a otra cuenta de Bridge. No se ha añadido, porque ya está verificada en la tuya.', 'Abrir Bridge', 'Si has sido tú, quita antes la dirección de la otra cuenta. Si no, no tienes que hacer nada.'],
    address_changed: ['Se ha cambiado tu correo de recuperación', 'Se ha cambiado la dirección de recuperación de tu cuenta. Los enlaces para restablecer la contraseña ya no se envían aquí.', 'Abrir mi cuenta', 'Si no has sido tú, cambia la contraseña ahora y avisa al administrador de tu servidor.'],
    password_changed: ['Se ha cambiado tu contraseña', 'Se ha restablecido la contraseña de tu cuenta y se han cerrado todas las sesiones.', 'Abrir mi cuenta', 'Si no has sido tú, pide ahora un enlace nuevo y avisa al administrador de tu servidor.'],
    password_removed: ['Se ha quitado tu contraseña', 'Ahora solo se puede entrar en tu cuenta con tus claves de acceso, y se han cerrado las demás sesiones.', 'Abrir mi cuenta', 'Si no has sido tú, crea ya una contraseña nueva con «¿Olvidaste tu contraseña?» en la pantalla de inicio de sesión.'],
    two_factor_off: ['Se ha desactivado la verificación en dos pasos', 'Se ha desactivado la verificación en dos pasos de tu cuenta. Ahora basta la contraseña o una clave de acceso para entrar.', 'Abrir mi cuenta', 'Si no has sido tú, cambia la contraseña ahora y vuelve a activar la verificación.'],
    passkey_added: ['Se ha añadido una clave de acceso', 'Se ha añadido una clave de acceso nueva a tu cuenta. Permite entrar sin contraseña.', 'Abrir mi cuenta', 'Si no has sido tú, elimina la clave en Ajustes › Seguridad y cambia la contraseña.'],
  } },
  ru: { hello: 'Здравствуйте, {name}!', time: 'Время', ip: 'IP-адрес', device: 'Устройство', mails: {
    verify: ['Подтвердите адрес электронной почты', 'Нажмите кнопку, чтобы подтвердить, что этот адрес принадлежит вам.', 'Подтвердить адрес', 'Ссылка действует 24 часа. Если вы этого не запрашивали, просто не обращайте внимания на это письмо.'],
    reset: ['Сброс пароля', 'Нажмите кнопку, чтобы задать новый пароль.', 'Задать новый пароль', 'Ссылка действует 1 час и только один раз. Если вы этого не запрашивали, ничего делать не нужно: пароль не изменился.'],
    device: ['Вход с нового устройства', 'В ваш аккаунт вошли с устройства или из места, которых раньше не было.', 'Открыть мой аккаунт', 'Если это были не вы, сразу смените пароль и завершите другие сеансы в разделе «Настройки › Безопасность».'],
    address_taken: ['Ваш адрес пытались указать в другом аккаунте', 'Кто-то пытался добавить этот адрес в другой аккаунт Bridge. Он не добавлен, потому что уже подтверждён в вашем.', 'Открыть Bridge', 'Если это были вы, сначала удалите адрес из другого аккаунта. Если нет, ничего делать не нужно.'],
    address_changed: ['Адрес для восстановления изменён', 'Адрес для восстановления вашего аккаунта изменён. Ссылки для сброса пароля больше не будут приходить на этот адрес.', 'Открыть мой аккаунт', 'Если это были не вы, сразу смените пароль и сообщите администратору сервера.'],
    password_changed: ['Пароль изменён', 'Пароль вашего аккаунта сброшен, все сеансы завершены.', 'Открыть мой аккаунт', 'Если это были не вы, сразу запросите новую ссылку для сброса и сообщите администратору сервера.'],
    password_removed: ['Пароль удалён', 'Теперь в ваш аккаунт можно войти только с ключами доступа, а все остальные сеансы завершены.', 'Открыть мой аккаунт', 'Если это были не вы, сразу задайте новый пароль по ссылке «Забыли пароль?» на экране входа.'],
    two_factor_off: ['Двухэтапная проверка отключена', 'В вашем аккаунте отключена двухэтапная проверка. Теперь для входа достаточно пароля или ключа доступа.', 'Открыть мой аккаунт', 'Если это были не вы, сразу смените пароль и снова включите проверку.'],
    passkey_added: ['Добавлен новый ключ доступа', 'В ваш аккаунт добавлен новый ключ доступа. С ним можно войти без пароля.', 'Открыть мой аккаунт', 'Если это были не вы, удалите ключ в разделе «Настройки › Безопасность» и смените пароль.'],
  } },
  ja: { hello: '{name} さん、', time: '日時', ip: 'IP アドレス', device: 'デバイス', mails: {
    verify: ['メールアドレスの確認', 'このアドレスがご自身のものであることを確認するには、ボタンを押してください。', 'アドレスを確認', 'リンクの有効期間は 24 時間です。心当たりがない場合は、このメールを無視してください。'],
    reset: ['パスワードの再設定', '新しいパスワードを設定するには、ボタンを押してください。', '新しいパスワードを設定', 'リンクは 1 時間、1 回だけ有効です。心当たりがない場合は何もする必要はありません。パスワードは変わっていません。'],
    device: ['新しいデバイスからのログイン', 'これまでに使われていないデバイスまたは場所から、あなたのアカウントにログインがありました。', 'アカウントを開く', 'ご自身でない場合は、すぐにパスワードを変更し、「設定 › セキュリティ」でほかのセッションを終了してください。'],
    address_taken: ['あなたのメールアドレスが別のアカウントで試されました', 'このアドレスを別の Bridge アカウントに追加しようとした人がいます。すでにあなたのアカウントで確認済みのため、追加されませんでした。', 'Bridge を開く', 'ご自身の場合は、先にもう一方のアカウントからアドレスを削除してください。そうでなければ何もする必要はありません。'],
    address_changed: ['復旧用メールアドレスが変更されました', 'アカウントの復旧用アドレスが変更されました。パスワード再設定のリンクは今後このアドレスには送信されません。', 'アカウントを開く', 'ご自身でない場合は、すぐにパスワードを変更し、サーバーの管理者に知らせてください。'],
    password_changed: ['パスワードが変更されました', 'アカウントのパスワードが再設定され、すべてのセッションが終了しました。', 'アカウントを開く', 'ご自身でない場合は、すぐに新しい再設定リンクを請求し、サーバーの管理者に知らせてください。'],
    password_removed: ['パスワードが削除されました', 'アカウントにはパスキーでのみログインできるようになり、ほかのセッションはすべて終了しました。', 'アカウントを開く', 'ご自身でない場合は、ログイン画面の「パスワードをお忘れですか？」からすぐに新しいパスワードを設定してください。'],
    two_factor_off: ['2 段階認証がオフになりました', 'アカウントの 2 段階認証がオフになりました。今後はパスワードまたはパスキーだけでログインできます。', 'アカウントを開く', 'ご自身でない場合は、すぐにパスワードを変更し、認証をもう一度オンにしてください。'],
    passkey_added: ['新しいパスキーが追加されました', 'アカウントに新しいパスキーが追加されました。パスワードなしでログインできます。', 'アカウントを開く', 'ご自身でない場合は、「設定 › セキュリティ」でパスキーを削除し、パスワードを変更してください。'],
  } },
  ko: { hello: '{name}님, 안녕하세요.', time: '시간', ip: 'IP 주소', device: '기기', mails: {
    verify: ['이메일 주소 확인', '이 주소가 본인의 것임을 확인하려면 버튼을 누르세요.', '주소 확인', '링크는 24시간 동안 유효합니다. 요청하지 않았다면 이 메일을 무시해도 됩니다.'],
    reset: ['비밀번호 재설정', '새 비밀번호를 설정하려면 버튼을 누르세요.', '새 비밀번호 설정', '링크는 1시간 동안 한 번만 사용할 수 있습니다. 요청하지 않았다면 아무것도 하지 않아도 됩니다. 비밀번호는 바뀌지 않았습니다.'],
    device: ['새 기기에서 로그인', '이전에 사용한 적이 없는 기기나 위치에서 계정에 로그인했습니다.', '내 계정 열기', '본인이 아니라면 지금 비밀번호를 바꾸고 설정 › 보안에서 다른 세션을 종료하세요.'],
    address_taken: ['다른 계정에서 이메일 주소를 사용하려고 했습니다', '누군가 이 주소를 다른 Bridge 계정에 추가하려고 했습니다. 이미 회원님의 계정에서 확인된 주소라 추가되지 않았습니다.', 'Bridge 열기', '본인이라면 먼저 다른 계정에서 주소를 삭제하세요. 아니라면 아무것도 하지 않아도 됩니다.'],
    address_changed: ['복구 이메일이 변경되었습니다', '계정의 복구 주소가 변경되었습니다. 비밀번호 재설정 링크는 더 이상 이 주소로 전송되지 않습니다.', '내 계정 열기', '본인이 아니라면 지금 비밀번호를 바꾸고 서버 관리자에게 알리세요.'],
    password_changed: ['비밀번호가 변경되었습니다', '계정의 비밀번호가 재설정되었고 모든 세션이 종료되었습니다.', '내 계정 열기', '본인이 아니라면 지금 새 재설정 링크를 요청하고 서버 관리자에게 알리세요.'],
    password_removed: ['비밀번호가 제거되었습니다', '이제 패스키로만 계정에 로그인할 수 있으며 다른 모든 세션이 종료되었습니다.', '내 계정 열기', '본인이 아니라면 로그인 화면의 “비밀번호를 잊으셨나요?”에서 바로 새 비밀번호를 설정하세요.'],
    two_factor_off: ['2단계 인증이 꺼졌습니다', '계정의 2단계 인증이 꺼졌습니다. 이제 비밀번호나 패스키만으로 로그인할 수 있습니다.', '내 계정 열기', '본인이 아니라면 지금 비밀번호를 바꾸고 인증을 다시 켜세요.'],
    passkey_added: ['새 패스키가 추가되었습니다', '계정에 새 패스키가 추가되었습니다. 비밀번호 없이 로그인할 수 있습니다.', '내 계정 열기', '본인이 아니라면 설정 › 보안에서 패스키를 삭제하고 비밀번호를 바꾸세요.'],
  } },
  zh: { hello: '{name}，你好：', time: '时间', ip: 'IP 地址', device: '设备', mails: {
    verify: ['验证你的邮箱地址', '请点击按钮，确认此地址属于你。', '验证地址', '链接在 24 小时内有效。如果不是你本人操作，可以忽略此邮件。'],
    reset: ['重置密码', '请点击按钮设置新密码。', '设置新密码', '链接在 1 小时内有效，且只能使用一次。如果不是你本人操作，无需处理；你的密码没有更改。'],
    device: ['新设备登录', '有人从以前未出现过的设备或位置登录了你的账户。', '打开我的账户', '如果不是你本人，请立即更改密码，并在“设置 › 安全”中结束其他会话。'],
    address_taken: ['有人在另一个账户中尝试使用你的邮箱', '有人试图将此地址添加到另一个 Bridge 账户。由于它已在你的账户中通过验证，因此未被添加。', '打开 Bridge', '如果是你本人，请先从另一个账户中移除该地址。否则无需处理。'],
    address_changed: ['你的恢复邮箱已更改', '你账户的恢复地址已更改。密码重置链接将不再发送到此地址。', '打开我的账户', '如果不是你本人，请立即更改密码并通知服务器管理员。'],
    password_changed: ['你的密码已更改', '你账户的密码已重置，所有会话均已结束。', '打开我的账户', '如果不是你本人，请立即重新申请重置链接并通知服务器管理员。'],
    password_removed: ['你的密码已移除', '现在只能用通行密钥登录你的账户，其他所有会话均已结束。', '打开我的账户', '如果不是你本人，请立即在登录界面通过“忘记密码？”设置新密码。'],
    two_factor_off: ['两步验证已关闭', '你账户的两步验证已关闭。现在仅凭密码或通行密钥即可登录。', '打开我的账户', '如果不是你本人，请立即更改密码并重新开启验证。'],
    passkey_added: ['已添加新的通行密钥', '你的账户已添加新的通行密钥，可用于无密码登录。', '打开我的账户', '如果不是你本人，请在“设置 › 安全”中移除该密钥并更改密码。'],
  } },
  pt: { hello: 'Olá, {name}!', time: 'Hora', ip: 'Endereço IP', device: 'Dispositivo', mails: {
    verify: ['Confirme seu endereço de e-mail', 'Pressione o botão para confirmar que este endereço é seu.', 'Confirmar endereço', 'O link vale por 24 horas. Se você não pediu isso, pode ignorar esta mensagem.'],
    reset: ['Redefinir a senha', 'Pressione o botão para definir uma nova senha.', 'Definir nova senha', 'O link vale por 1 hora e só uma vez. Se você não pediu isso, não precisa fazer nada; sua senha não mudou.'],
    device: ['Entrada em um novo dispositivo', 'Alguém entrou na sua conta a partir de um dispositivo ou lugar nunca visto antes.', 'Abrir minha conta', 'Se não foi você, mude a senha agora e encerre as outras sessões em Configurações › Segurança.'],
    address_taken: ['Tentaram usar seu e-mail em outra conta', 'Alguém tentou adicionar este endereço a outra conta do Bridge. Ele não foi adicionado, pois já está confirmado na sua.', 'Abrir o Bridge', 'Se foi você, remova antes o endereço da outra conta. Se não, não precisa fazer nada.'],
    address_changed: ['Seu e-mail de recuperação foi alterado', 'O endereço de recuperação da sua conta foi alterado. Os links para redefinir a senha não são mais enviados para cá.', 'Abrir minha conta', 'Se não foi você, mude a senha agora e avise o administrador do seu servidor.'],
    password_changed: ['Sua senha foi alterada', 'A senha da sua conta foi redefinida e todas as sessões foram encerradas.', 'Abrir minha conta', 'Se não foi você, peça agora um novo link e avise o administrador do seu servidor.'],
    password_removed: ['Sua senha foi removida', 'Agora só é possível entrar na sua conta com as chaves de acesso, e todas as outras sessões foram encerradas.', 'Abrir minha conta', 'Se não foi você, defina já uma nova senha em “Esqueceu a senha?” na tela de entrada.'],
    two_factor_off: ['A verificação em duas etapas foi desativada', 'A verificação em duas etapas da sua conta foi desativada. Agora basta a senha ou uma chave de acesso para entrar.', 'Abrir minha conta', 'Se não foi você, mude a senha agora e ative a verificação de novo.'],
    passkey_added: ['Uma nova chave de acesso foi adicionada', 'Uma nova chave de acesso foi adicionada à sua conta. Com ela é possível entrar sem senha.', 'Abrir minha conta', 'Se não foi você, remova a chave em Configurações › Segurança e mude a senha.'],
  } },
  de: { hello: 'Hallo {name},', time: 'Zeit', ip: 'IP-Adresse', device: 'Gerät', mails: {
    verify: ['E-Mail-Adresse bestätigen', 'Drücke auf die Schaltfläche, um zu bestätigen, dass diese Adresse dir gehört.', 'Adresse bestätigen', 'Der Link gilt 24 Stunden. Wenn du das nicht angefordert hast, kannst du diese Nachricht ignorieren.'],
    reset: ['Passwort zurücksetzen', 'Drücke auf die Schaltfläche, um ein neues Passwort festzulegen.', 'Neues Passwort festlegen', 'Der Link gilt 1 Stunde und nur einmal. Wenn du das nicht angefordert hast, musst du nichts tun; dein Passwort ist unverändert.'],
    device: ['Anmeldung von einem neuen Gerät', 'Bei deinem Konto hat sich jemand von einem bisher unbekannten Gerät oder Ort angemeldet.', 'Mein Konto öffnen', 'Wenn du das nicht warst, ändere sofort dein Passwort und beende die anderen Sitzungen unter Einstellungen › Sicherheit.'],
    address_taken: ['Deine E-Mail-Adresse wurde bei einem anderen Konto versucht', 'Jemand wollte diese Adresse zu einem anderen Bridge-Konto hinzufügen. Sie wurde nicht hinzugefügt, weil sie bei deinem bereits bestätigt ist.', 'Bridge öffnen', 'Wenn du das warst, entferne die Adresse zuerst aus dem anderen Konto. Wenn nicht, musst du nichts tun.'],
    address_changed: ['Deine Wiederherstellungsadresse wurde geändert', 'Die Wiederherstellungsadresse deines Kontos wurde geändert. Links zum Zurücksetzen des Passworts kommen nicht mehr an diese Adresse.', 'Mein Konto öffnen', 'Wenn du das nicht warst, ändere sofort dein Passwort und melde es der Verwaltung deines Servers.'],
    password_changed: ['Dein Passwort wurde geändert', 'Das Passwort deines Kontos wurde zurückgesetzt und alle Sitzungen wurden beendet.', 'Mein Konto öffnen', 'Wenn du das nicht warst, fordere sofort einen neuen Link an und melde es der Verwaltung deines Servers.'],
    password_removed: ['Dein Passwort wurde entfernt', 'Dein Konto lässt sich jetzt nur noch mit deinen Passkeys öffnen, und alle anderen Sitzungen wurden beendet.', 'Mein Konto öffnen', 'Wenn du das nicht warst, lege sofort über „Passwort vergessen?“ auf der Anmeldeseite ein neues Passwort fest.'],
    two_factor_off: ['Die Bestätigung in zwei Schritten wurde ausgeschaltet', 'Für dein Konto wurde die Bestätigung in zwei Schritten ausgeschaltet. Zum Anmelden genügt jetzt das Passwort oder ein Passkey.', 'Mein Konto öffnen', 'Wenn du das nicht warst, ändere sofort dein Passwort und schalte die Bestätigung wieder ein.'],
    passkey_added: ['Ein neuer Passkey wurde hinzugefügt', 'Zu deinem Konto wurde ein neuer Passkey hinzugefügt. Damit ist die Anmeldung ohne Passwort möglich.', 'Mein Konto öffnen', 'Wenn du das nicht warst, entferne den Passkey unter Einstellungen › Sicherheit und ändere dein Passwort.'],
  } },
  fr: { hello: 'Bonjour {name},', time: 'Heure', ip: 'Adresse IP', device: 'Appareil', mails: {
    verify: ['Confirmez votre adresse e-mail', 'Appuyez sur le bouton pour confirmer que cette adresse est la vôtre.', 'Confirmer l’adresse', 'Le lien est valable 24 heures. Si vous n’avez rien demandé, vous pouvez ignorer ce message.'],
    reset: ['Réinitialiser le mot de passe', 'Appuyez sur le bouton pour définir un nouveau mot de passe.', 'Définir un mot de passe', 'Le lien est valable 1 heure et une seule fois. Si vous n’avez rien demandé, vous n’avez rien à faire ; votre mot de passe n’a pas changé.'],
    device: ['Connexion depuis un nouvel appareil', 'Quelqu’un s’est connecté à votre compte depuis un appareil ou un lieu jamais vu auparavant.', 'Ouvrir mon compte', 'Si ce n’était pas vous, changez tout de suite votre mot de passe et fermez les autres sessions dans Paramètres › Sécurité.'],
    address_taken: ['Votre adresse e-mail a été essayée sur un autre compte', 'Quelqu’un a essayé d’ajouter cette adresse à un autre compte Bridge. Elle n’a pas été ajoutée, car elle est déjà confirmée sur le vôtre.', 'Ouvrir Bridge', 'Si c’était vous, retirez d’abord l’adresse de l’autre compte. Sinon, vous n’avez rien à faire.'],
    address_changed: ['Votre adresse de récupération a été modifiée', 'L’adresse de récupération de votre compte a été modifiée. Les liens de réinitialisation ne sont plus envoyés à cette adresse.', 'Ouvrir mon compte', 'Si ce n’était pas vous, changez tout de suite votre mot de passe et prévenez l’administrateur de votre serveur.'],
    password_changed: ['Votre mot de passe a été modifié', 'Le mot de passe de votre compte a été réinitialisé et toutes les sessions ont été fermées.', 'Ouvrir mon compte', 'Si ce n’était pas vous, demandez tout de suite un nouveau lien et prévenez l’administrateur de votre serveur.'],
    password_removed: ['Votre mot de passe a été supprimé', 'Votre compte ne s’ouvre plus qu’avec vos clés d’accès, et toutes les autres sessions ont été fermées.', 'Ouvrir mon compte', 'Si ce n’était pas vous, définissez tout de suite un nouveau mot de passe avec « Mot de passe oublié ? » sur l’écran de connexion.'],
    two_factor_off: ['La validation en deux étapes a été désactivée', 'La validation en deux étapes de votre compte a été désactivée. Un mot de passe ou une clé d’accès suffit désormais pour se connecter.', 'Ouvrir mon compte', 'Si ce n’était pas vous, changez votre mot de passe maintenant et réactivez la validation.'],
    passkey_added: ['Une clé d’accès a été ajoutée', 'Une nouvelle clé d’accès a été ajoutée à votre compte. Elle permet de se connecter sans mot de passe.', 'Ouvrir mon compte', 'Si ce n’était pas vous, supprimez la clé dans Paramètres › Sécurité et changez votre mot de passe.'],
  } },
};

export function mailWords(locale: unknown): Words {
  return TEXTS[normalizeServerLocale(locale)] ?? TEXTS.en as Words;
}
