import { type ReactElement, useEffect, useState } from 'react';
import type { ChatModel, ProjectInfo } from '../shared/types';
import { fetchProjects, filterProjects, startChat } from './chat';
import { Composer } from './Composer';
import { Icon } from './icons';
import { keyboardBlur, lendKeyboard, useKeyboardRelease } from './keyboard';

const MODELS: Array<{ value: ChatModel; label: string; title: string }> = [
  { value: 'default', label: 'Usual', title: 'The model Claude Code is set to use' },
  { value: 'opus', label: 'Opus', title: 'The most capable model' },
  { value: 'sonnet', label: 'Sonnet', title: 'Fast and capable' },
  { value: 'haiku', label: 'Haiku', title: 'The fastest model, for small jobs' },
];

/** Longest first instruction. The hub refuses longer ones. */
const MAX_CHARS = 20_000;

export interface NewChatProps {
  /** This page runs on a phone, which cannot start chats in folders Claude Code does not trust. */
  onPhone: boolean;
  onCancel: () => void;
  /** The chat was started; its session id. */
  onStarted: (id: string) => void;
  /** Starting chats from a phone is switched off at the computer: the reason. */
  blockedBecause?: string;
}

/**
 * Starts a new Claude Code chat in one of the user's projects: pick the project, optionally a
 * model, write the instruction (with pictures) and start. The chat runs on the computer, in
 * that project's folder, and asks before acting like any other chat.
 */
export function NewChat({ onPhone, onCancel, onStarted, blockedBecause }: NewChatProps): ReactElement {
  const [projects, setProjects] = useState<ProjectInfo[] | undefined | null>(undefined);
  const [search, setSearch] = useState('');
  const [chosen, setChosen] = useState<ProjectInfo | undefined>(undefined);
  const [model, setModel] = useState<ChatModel>('default');
  useKeyboardRelease();

  useEffect(() => {
    let cancelled = false;
    void fetchProjects().then((list) => {
      if (!cancelled) setProjects(list ?? null);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const found = projects ? filterProjects(projects, search) : [];

  return (
    <div className="newchat">
      <div className="detail__head">
        <button type="button" className="tool" onClick={onCancel} title="Back to all agents" aria-label="Back to all agents">
          <Icon name="back" />
        </button>
        <h2 className="detail__title">New chat</h2>
      </div>

      <div className="newchat__body">
        <h3 className="detail__label">Project</h3>
        {chosen ? (
          <div className="newchat__chosen">
            <span className="newchat__name">{chosen.name}</span>
            <span className="newchat__path">{chosen.path}</span>
            {chosen.trusted === false && <span className="newchat__untrusted">Not opened with Claude Code yet: it runs without this folder's own settings.</span>}
            <button type="button" className="linkbtn" onClick={() => setChosen(undefined)}>
              Change
            </button>
          </div>
        ) : (
          <>
            <input
              className="typed"
              type="search"
              data-keyboard=""
              value={search}
              placeholder="Search your projects"
              aria-label="Search your projects"
              onPointerDown={lendKeyboard}
              onBlur={keyboardBlur}
              onChange={(event) => setSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') event.currentTarget.blur();
                if (event.key === 'Enter' && found.length === 1) setChosen(found[0]);
              }}
            />
            {projects === undefined && <p className="newchat__hint">Loading your projects…</p>}
            {projects === null && <p className="newchat__hint">The project list could not be loaded.</p>}
            {projects && found.length === 0 && <p className="newchat__hint">{projects.length === 0 ? 'No projects found. Open a folder with Claude Code once, and it appears here.' : 'No project matches.'}</p>}
            {found.length > 0 && (
              <ul className="newchat__projects">
                {found.map((project) => (
                  <li key={project.path}>
                    <button type="button" className="newchat__project" onClick={() => setChosen(project)} title={project.path} disabled={onPhone && project.trusted === false}>
                      <span className="newchat__name">{project.name}</span>
                      <span className="newchat__path">{project.path}</span>
                      {project.trusted === false && (
                        <span className="newchat__untrusted">{onPhone ? 'Open it with Claude Code on the computer once first' : 'Not opened with Claude Code yet'}</span>
                      )}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}

        <h3 className="detail__label">Model</h3>
        <div className="newchat__models" role="radiogroup" aria-label="Model">
          {MODELS.map((option) => (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={model === option.value}
              className={`newchat__model${model === option.value ? ' newchat__model--on' : ''}`}
              title={option.title}
              onClick={() => setModel(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>

      <Composer
        draftKey="new-chat"
        placeholder="What should Claude do?"
        sendLabel="Start chat"
        allowImages
        needsText
        maxChars={MAX_CHARS}
        blockedBecause={blockedBecause ?? (chosen ? undefined : 'Choose a project first.')}
        note="Runs on your computer in this folder, and asks before it changes anything."
        onSend={async (text, images) => {
          if (!chosen) return 'Choose a project first.';
          const result = await startChat(chosen.path, text, images, model);
          if (!result.ok) return result.error;
          onStarted(result.value);
          return null;
        }}
      />
    </div>
  );
}
