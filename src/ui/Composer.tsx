import { type ClipboardEvent, type DragEvent, type ReactElement, useEffect, useRef, useState } from 'react';
import type { ImageAttachment } from '../shared/types';
import { shrinkImage } from './chat';
import { Icon } from './icons';
import { giveKeyboardBack, isTouchScreen, keyboardBlur, lendKeyboard, useKeyboardRelease } from './keyboard';

/** Most pictures on one instruction. The hub refuses more. */
const MAX_IMAGES = 4;
/** Drafts that were not sent, by chat, so going back to the list and returning keeps them. */
const drafts = new Map<string, string>();

export interface ComposerProps {
  /** Keeps an unsent draft under this name while the box is closed. */
  draftKey?: string;
  placeholder: string;
  sendLabel: string;
  /** Whether pictures can be attached. */
  allowImages: boolean;
  maxChars: number;
  /** Shown under the box while nothing else is: what sending does. */
  note?: string;
  /** Sending is not possible now (typing still is); the reason is shown instead of the note. */
  blockedBecause?: string;
  /** Text is needed to send (pictures alone are not enough). */
  needsText?: boolean;
  /**
   * Sends the instruction.
   * @returns null when it was sent, or a message to show
   */
  onSend: (text: string, images: ImageAttachment[]) => Promise<string | null>;
  /** Shown as a Stop button while the agent is working. */
  onStop?: () => Promise<boolean>;
}

/**
 * A box for writing to an agent, with pictures. Pictures come from the attach button (on a
 * phone that offers the camera too), from pasting a screenshot, or from dropping a file on the
 * box. They are shrunk before sending. On a computer Enter sends and Shift+Enter starts a new
 * line; on a phone Enter starts a new line and the button sends.
 */
export function Composer({ draftKey, placeholder, sendLabel, allowImages, maxChars, note, blockedBecause, needsText, onSend, onStop }: ComposerProps): ReactElement {
  const [text, setText] = useState(() => (draftKey ? (drafts.get(draftKey) ?? '') : ''));
  const [images, setImages] = useState<ImageAttachment[]>([]);
  const [reading, setReading] = useState(0);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  useKeyboardRelease();

  useEffect(() => {
    if (!draftKey) return;
    if (text) drafts.set(draftKey, text);
    else drafts.delete(draftKey);
  }, [draftKey, text]);

  // The Stop button comes back for the next turn.
  useEffect(() => {
    if (!onStop) setStopping(false);
  }, [onStop]);

  const addFiles = async (files: Iterable<File>): Promise<void> => {
    const pictures = [...files].filter((file) => file.type.startsWith('image/'));
    if (pictures.length === 0) return;
    if (images.length + pictures.length > MAX_IMAGES) {
      setProblem(`At most ${MAX_IMAGES} pictures can be attached.`);
      return;
    }
    setProblem(null);
    setReading((n) => n + pictures.length);
    for (const file of pictures) {
      try {
        const image = await shrinkImage(file);
        setImages((prev) => (prev.length < MAX_IMAGES ? [...prev, image] : prev));
      } catch {
        setProblem('One of the pictures could not be read.');
      } finally {
        setReading((n) => n - 1);
      }
    }
  };

  const trimmed = text.trim();
  const ready = !blockedBecause && !sending && reading === 0 && (trimmed.length > 0 || (!needsText && images.length > 0)) && trimmed.length <= maxChars;

  const submit = async (): Promise<void> => {
    if (!ready) return;
    setSending(true);
    setProblem(null);
    const error = await onSend(trimmed, images);
    setSending(false);
    if (error) {
      setProblem(error);
      return;
    }
    setText('');
    setImages([]);
    giveKeyboardBack();
  };

  const stop = async (): Promise<void> => {
    if (!onStop) return;
    setStopping(true);
    if (!(await onStop())) {
      setStopping(false);
      setProblem('It could not be stopped. It may have finished already.');
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    if (!allowImages) return;
    const files = [...event.clipboardData.items].filter((item) => item.kind === 'file').map((item) => item.getAsFile()).filter((file): file is File => file !== null);
    if (files.some((file) => file.type.startsWith('image/'))) {
      event.preventDefault();
      void addFiles(files);
    }
  };

  const onDrop = (event: DragEvent<HTMLDivElement>): void => {
    if (!allowImages || event.dataTransfer.files.length === 0) return;
    event.preventDefault();
    void addFiles(event.dataTransfer.files);
  };

  const overLimit = trimmed.length > maxChars;
  const message = problem ?? blockedBecause ?? (overLimit ? `${trimmed.length - maxChars} characters too long.` : reading > 0 ? 'Reading the picture…' : note);

  return (
    <div className="compose" onDragOver={(event) => allowImages && event.preventDefault()} onDrop={onDrop}>
      {images.length > 0 && (
        <ul className="compose__pictures">
          {images.map((image, index) => (
            <li key={index} className="compose__picture">
              <img src={`data:${image.mediaType};base64,${image.data}`} alt={`Picture ${index + 1}`} />
              <button type="button" className="compose__unpick" onClick={() => setImages(images.filter((_, i) => i !== index))} title="Remove this picture" aria-label={`Remove picture ${index + 1}`}>
                <Icon name="close" size={11} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <textarea
        className="compose__text"
        data-keyboard=""
        value={text}
        rows={2}
        placeholder={placeholder}
        aria-label={placeholder}
        disabled={sending}
        onPointerDown={lendKeyboard}
        onBlur={keyboardBlur}
        onPaste={onPaste}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Escape') event.currentTarget.blur();
          if (event.key === 'Enter' && !event.shiftKey && !isTouchScreen()) {
            event.preventDefault();
            void submit();
          }
        }}
      />
      <div className="compose__bar">
        {allowImages && (
          <>
            <button
              type="button"
              className="tool"
              disabled={sending || images.length >= MAX_IMAGES}
              onClick={() => fileInput.current?.click()}
              title="Attach pictures"
              aria-label="Attach pictures"
            >
              <Icon name="attach" />
            </button>
            <input
              ref={fileInput}
              type="file"
              accept="image/*"
              multiple
              hidden
              onChange={(event) => {
                const files = event.target.files ? [...event.target.files] : [];
                event.target.value = '';
                void addFiles(files);
              }}
            />
          </>
        )}
        <span className={`compose__note${problem || overLimit ? ' compose__note--problem' : ''}`} role={problem ? 'status' : undefined}>
          {message}
        </span>
        {onStop && (
          <button type="button" className="btn compose__stop" disabled={stopping} onClick={() => void stop()}>
            <Icon name="stop" size={12} />
            {stopping ? 'Stopping…' : 'Stop'}
          </button>
        )}
        <button type="button" className="btn btn--send" disabled={!ready} onClick={() => void submit()}>
          {sending ? 'Sending…' : sendLabel}
        </button>
      </div>
    </div>
  );
}
