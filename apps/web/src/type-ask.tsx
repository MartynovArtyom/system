// «Попросить сменить тип» (карточка 5.13; Э66; Т16.36): просьба — обычное сообщение в новом чате с пометкой, о какой
// вещи речь. Согласна ли модель, видно там же.
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { createChat, getChat, getSubtypes, sendMessage, type BaseCard, type Subtype } from './api';
import { useApp } from './app-context';
import { SUBTYPED, typeText } from './base-model';
import { useConnections } from './chat-model';
import { t, type Lang } from './i18n';
import { fill } from './notification-text';
import { signedOut } from './notifications-context';
import { navigate } from './router';
import { thingAddress } from './thing-model';

const TYPES = ['document', 'image', 'file'] as const;

const draft = (type: string, subtype: string, subtypes: readonly Subtype[], lang: Lang): string =>
  fill(lang, 'typeAskDraft', { type: typeText(type, subtype === '' ? null : subtype, subtypes, lang) });

/** Кнопка есть, когда просьбу кто-то выполнит: файл не личный (ему тип не меняют), у модели по умолчанию есть инструменты. */
export function TypeAsk({ card }: { card: BaseCard }): ReactNode {
  const { tr, lang } = useApp();
  const { conns } = useConnections();
  const [personal, setPersonal] = useState<boolean | null>(card.chatId === null ? false : null);
  const [subtypes, setSubtypes] = useState<Subtype[]>([]);
  const [open, setOpen] = useState(false);
  const [type, setType] = useState(card.type);
  const [subtype, setSubtype] = useState(card.subtype ?? '');
  /** null — текст просьбы собран из выбора; человек правил — остаётся его. */
  const [own, setOwn] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [fail, setFail] = useState<'empty' | 'failed' | null>(null);
  const { chatId } = card;

  useEffect(() => {
    let alive = true;
    getSubtypes().then((list) => alive && setSubtypes(list), (err: unknown) => void signedOut(err));
    // Личный ли файл, видно по чату, где он родился; чат не открылся — кнопки нет.
    if (chatId !== null) getChat(chatId).then((c) => alive && setPersonal(c.personal), (err: unknown) => void signedOut(err));
    return () => {
      alive = false;
    };
  }, [chatId]);

  if (personal !== false || conns?.find((c) => c.role === 'main')?.defaultModelTools !== true) return null;
  if (!open) {
    return (
      <div>
        <button type="button" data-testid="thing-type-ask" onClick={() => setOpen(true)}>
          {tr('typeAsk')}
        </button>
      </div>
    );
  }

  const text = own ?? draft(type, subtype, subtypes, lang);
  const send = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    if (text.trim() === '') return setFail('empty');
    setBusy(true);
    setFail(null);
    try {
      const chat = await createChat();
      await sendMessage(chat.id, text.trim(), [], card.id);
      navigate(thingAddress({ id: chat.id, kind: 'chat' }));
    } catch (err) {
      if (signedOut(err)) return;
      setBusy(false);
      setFail('failed');
    }
  };
  return (
    <form className="llm-row type-ask" data-testid="type-ask-form" onSubmit={(e) => void send(e)}>
      <p className="hint">{tr('typeAskHint')}</p>
      <div className="base-filters">
        <label>
          {tr('baseType')}
          <select data-testid="type-ask-type" value={type} onChange={(e) => {
            setType(e.target.value);
            setSubtype('');
          }}>
            {TYPES.map((x) => (
              <option key={x} value={x}>
                {t(lang, `baseType_${x}`)}
              </option>
            ))}
          </select>
        </label>
        {type === SUBTYPED && subtypes.length > 0 && (
          <label>
            {tr('baseSubtype')}
            <select data-testid="type-ask-subtype" value={subtype} onChange={(e) => setSubtype(e.target.value)}>
              <option value="">{tr('journalNothing')}</option>
              {subtypes.map((s) => (
                <option key={s.code} value={s.code}>
                  {s.names[lang]}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <label className="field">
        {tr('typeAskText')}
        <textarea data-testid="type-ask-text" rows={3} maxLength={2000} value={text} onChange={(e) => setOwn(e.target.value)} />
      </label>
      {fail && (
        <p role="alert" className="save-error" data-testid="type-ask-error" data-error={fail}>
          {tr(`typeAskError_${fail}`)}
        </p>
      )}
      <div className="actions">
        <button type="submit" className="primary" data-testid="type-ask-send" disabled={busy}>
          {tr('typeAskSend')}
        </button>
        <button type="button" data-testid="type-ask-cancel" disabled={busy} onClick={() => setOpen(false)}>
          {tr('accessCancel')}
        </button>
      </div>
    </form>
  );
}
