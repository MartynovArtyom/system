// Почта Системы (карточка 1.4): свой SMTP-клиент без зависимостей.
export {
  sendMail,
  buildMessage,
  dotStuff,
  encodeHeaderWord,
  assertAddress,
  assertHeader,
  SmtpError,
  MAX_REPLY_LINE,
  type SmtpSettings,
  type MailMessage,
  type SendOptions,
} from './smtp.js';
export {
  parseMailSettings,
  isValidCa,
  inviteMail,
  personalClosedMail,
  MAIL_FIELDS,
  type MailSettingsForm,
  type MailSettingsError,
  type MailLanguage,
} from './settings.js';
