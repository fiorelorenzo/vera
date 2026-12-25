/** TENANT-ONLY. The components of the basic catalog that show and arrange: Text, Image, Row, Column, List, Card, Tabs, Divider, Button. */
import { useContext, useId, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { Button } from '@librechat/client';
import { CardButton } from '@librechat/chat/components';
import type { CardButtonRole } from '@librechat/chat/components';
import {
  PRESENT_SEND_ID,
  childRefs,
  inputKey,
  readAction,
  resolveOpenTarget,
  resolveText,
  visibleText,
} from 'librechat-data-provider';
import type { NodeProps } from './context';
import CardNote from '~/components/Chat/ActionCard/CardNote';
import { Children, Node } from './Node';
import SurfaceImage from './SurfaceImage';
import { InertContext, useSurface } from './context';
import { sendCaptionKey } from './send';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

export function accessibleLabel(
  component: NodeProps['component'],
  data: unknown,
  scope: string,
): string | undefined {
  const accessibility = component['@accessibility'] as { label?: unknown } | undefined;
  return resolveText(accessibility?.label, data, scope) || undefined;
}

export function Text({ component, scope }: NodeProps): ReactNode {
  const { data } = useSurface();
  const inert = useContext(InertContext);
  const text = resolveText(component.text, data, scope);
  const caption = component.variant === 'caption';
  if (inert) {
    return (
      <span
        className={cn('min-w-0 [overflow-wrap:anywhere] whitespace-pre-wrap', caption && 'text-xs')}
      >
        {text}
      </span>
    );
  }
  return (
    <CardNote
      addresses
      text={text}
      className={cn(
        'min-w-0',
        caption ? 'text-text-secondary text-xs [&_*]:text-inherit' : 'text-text-primary text-sm',
      )}
    />
  );
}

const IMAGE_CLASS: Record<string, string> = {
  icon: 'size-6',
  avatar: 'size-10 rounded-full',
  smallFeature: 'h-12 w-16 shrink-0',
  mediumFeature: 'h-32 w-full',
  largeFeature: 'h-48 w-full',
  header: 'h-40 w-full',
};

export function Image({ component, scope }: NodeProps): ReactNode {
  const { data } = useSurface();
  return (
    <SurfaceImage
      source={component.url}
      scope={scope}
      alt={resolveText(component.description, data, scope)}
      className={IMAGE_CLASS[String(component.variant ?? 'mediumFeature')]}
    />
  );
}

const JUSTIFY: Record<string, string> = {
  start: 'justify-start',
  center: 'justify-center',
  end: 'justify-end',
  spaceBetween: 'justify-between',
  spaceAround: 'justify-around',
  spaceEvenly: 'justify-evenly',
  stretch: 'justify-stretch',
};

const ALIGN: Record<string, string> = {
  start: 'items-start',
  center: 'items-center',
  end: 'items-end',
  stretch: 'items-stretch',
};

export function Row({ component, scope }: NodeProps): ReactNode {
  return (
    <div
      className={cn(
        'flex min-w-0 flex-row flex-wrap gap-2',
        JUSTIFY[String(component.justify ?? 'start')],
        ALIGN[String(component.align ?? 'start')],
      )}
    >
      <Children of={component.children} scope={scope} />
    </div>
  );
}

export function Column({ component, scope }: NodeProps): ReactNode {
  return (
    <div
      className={cn(
        'flex min-w-0 flex-col gap-3',
        JUSTIFY[String(component.justify ?? 'start')],
        ALIGN[String(component.align ?? 'stretch')],
      )}
    >
      <Children of={component.children} scope={scope} />
    </div>
  );
}

export function List({ component, scope }: NodeProps): ReactNode {
  const { data } = useSurface();
  const horizontal = component.direction === 'horizontal';
  return (
    <ul
      className={cn(
        'flex min-w-0 gap-2',
        horizontal ? 'flex-row overflow-x-auto' : 'flex-col',
        ALIGN[String(component.align ?? 'stretch')],
      )}
      {...(horizontal && { tabIndex: 0 })}
    >
      {childRefs(component.children, data, scope).map((child) => (
        <li key={child.key} className={cn('min-w-0', horizontal && 'shrink-0')}>
          <Node id={child.id} scope={child.scope} />
        </li>
      ))}
    </ul>
  );
}

export function Card({ component, scope }: NodeProps): ReactNode {
  return (
    <div className="border-border-light bg-surface-primary min-w-0 rounded-md border p-3">
      <Node id={String(component.child)} scope={scope} />
    </div>
  );
}

export function Tabs({ component, scope }: NodeProps): ReactNode {
  const { data } = useSurface();
  const id = useId();
  const [selected, setSelected] = useState(0);
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  const tabs = component.tabs as Array<{ title: unknown; child: string }>;
  const at = Math.min(selected, tabs.length - 1);
  const move = (event: KeyboardEvent) => {
    const steps: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1 };
    if (!(event.key in steps)) {
      return;
    }
    event.preventDefault();
    const next = (at + steps[event.key] + tabs.length) % tabs.length;
    setSelected(next);
    buttons.current[next]?.focus();
  };
  return (
    <div className="min-w-0">
      <div role="tablist" className="mb-2 flex flex-wrap gap-1">
        {tabs.map((tab, index) => (
          <button
            key={index}
            ref={(element) => {
              buttons.current[index] = element;
            }}
            type="button"
            role="tab"
            id={`${id}-tab-${index}`}
            aria-selected={index === at}
            aria-controls={`${id}-panel`}
            tabIndex={index === at ? 0 : -1}
            className={cn(
              'border-border-light text-text-secondary focus-visible:ring-ring-primary min-h-8 rounded-md border px-2 text-xs focus-visible:ring-2 focus-visible:outline-none',
              index === at && 'bg-surface-tertiary text-text-primary font-semibold',
            )}
            onClick={() => setSelected(index)}
            onKeyDown={move}
          >
            {resolveText(tab.title, data, scope)}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-tab-${at}`}>
        <Node id={tabs[at].child} scope={scope} />
      </div>
    </div>
  );
}

export function Divider({ component }: NodeProps): ReactNode {
  return component.axis === 'vertical' ? (
    <div
      role="separator"
      aria-orientation="vertical"
      className="bg-border-light w-px self-stretch"
    />
  ) : (
    <hr className="border-border-light w-full" />
  );
}

const DESTRUCTIVE_ACTIONS: Record<string, true> = { decline: true, dismiss: true };

/**
 * A button of a surface: what it shows, the host an outside link goes to, and nothing else it can say. It is named by the words on
 * it; an `@accessibility` label names only a button that shows none, so a surface cannot show one thing and announce another.
 */
export function ActionButton({
  component,
  scope,
  caption,
  describedBy,
  children,
}: NodeProps & { caption: string; describedBy?: string; children: ReactNode }): ReactNode {
  const { data, press, pressable, pressedKey, busy, callId } = useSurface();
  const action = readAction(component, data, scope);
  if (action == null) {
    return null;
  }
  const target = action.name === 'open' ? resolveOpenTarget(action.context.url) : null;
  const host = target?.kind === 'link' ? `(${target.host})` : undefined;
  const key = inputKey(component.id, scope);
  const pressed = pressedKey === key;
  let intent: CardButtonRole = component.variant === 'primary' ? 'primary' : 'secondary';
  if (component.variant !== 'primary' && action.name in DESTRUCTIVE_ACTIONS) {
    intent = 'decline';
  }
  const label = caption === '' ? accessibleLabel(component, data, scope) : undefined;
  const shared = {
    'aria-label': label && [label, host].filter(Boolean).join(' '),
    'aria-describedby': action.name === 'call_tool' ? callId(key) : describedBy,
    'aria-pressed': pressed || undefined,
    disabled: !pressable(component, scope),
    onClick: () => press(component, scope),
  };
  const content = (
    <InertContext.Provider value={true}>
      {children}
      {host != null && <span className="text-xs font-normal opacity-80">{host}</span>}
    </InertContext.Provider>
  );
  if (component.variant === 'borderless') {
    return (
      <Button {...shared} type="button" variant="link" size="sm">
        {content}
      </Button>
    );
  }
  return (
    <CardButton
      {...shared}
      intent={intent}
      loading={pressed && busy}
      className="h-auto min-h-10 max-w-full [overflow-wrap:anywhere] whitespace-normal"
    >
      {content}
    </CardButton>
  );
}

export function ButtonNode({ component, scope }: NodeProps): ReactNode {
  const { surface, data } = useSurface();
  const localize = useLocalize();
  const id = String(component.child);
  const child = surface.components.get(id);
  const added = component.id === PRESENT_SEND_ID ? localize(sendCaptionKey(surface)) : null;
  let content: ReactNode = added;
  if (added == null) {
    content =
      child?.component === 'Text' ? (
        resolveText(child.text, data, scope)
      ) : (
        <Node id={id} scope={scope} />
      );
  }
  return (
    <ActionButton
      component={component}
      scope={scope}
      caption={added ?? visibleText(surface, id, data, scope)}
    >
      {content}
    </ActionButton>
  );
}
