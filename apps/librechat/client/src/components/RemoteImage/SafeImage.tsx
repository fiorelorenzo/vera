/**
 * The one way a picture named by a model's text or card, or by somebody else's, is drawn
 * (docs/develop/head/tool-files.md, "A picture of another site waits for a press"). The head's own pictures draw as an `<img>`; one of another origin is not
 * requested: in its place a line with its site, its text alternative, its address and a button that loads that one
 * picture, with no referrer. `__tests__/surfaces.spec.ts` fails for a surface that draws a picture any other way.
 */
import { createContext, useContext, useId, useRef } from 'react';
import type { CSSProperties, MouseEvent, ReactNode } from 'react';
import { remoteImageAddress } from '~/utils/remoteImage';
import { usePressed } from './store';
import { useLocalize } from '~/hooks';
import Address from './Address';
import { cn } from '~/utils';

/** Set over text an administrator wrote in the installation's settings, whose pictures load as written. */
export const AdminImagesContext = createContext(false);

export type SafeImageProps = {
  src?: string;
  alt?: string;
  title?: string;
  className?: string;
  style?: CSSProperties;
  loading?: 'lazy' | 'eager';
  /** The caller knows the file is the head's own, such as one of the turn's attachments in the installation's storage. */
  own?: boolean;
  /** A box the picture is drawn in; the line that stands for a held picture takes none. */
  boxClassName?: string;
  /** How the line sits where a picture's box would be. */
  heldClassName?: string;
};

function Held({
  address,
  alt,
  className,
  onLoad,
}: {
  address: URL;
  alt?: string;
  className?: string;
  onLoad: () => void;
}): ReactNode {
  const localize = useLocalize();
  const id = useId();
  const site = address.host;
  const press = (event: MouseEvent) => {
    /* The picture may sit inside a link, which the press must not follow. */
    event.preventDefault();
    event.stopPropagation();
    onLoad();
  };
  return (
    <span
      data-testid="remote-image"
      className={cn('text-text-secondary flex max-w-full flex-col items-start text-sm', className)}
    >
      <span id={`${id}-line`} className="max-w-full [overflow-wrap:anywhere]">
        {localize('com_ui_remote_image', { 0: site })}{' '}
        <button
          type="button"
          className="text-text-primary focus-visible:ring-ring-primary rounded-sm underline underline-offset-2 focus-visible:ring-2 focus-visible:outline-none"
          aria-label={localize('com_ui_remote_image_load_label', { 0: site })}
          aria-describedby={`${id}-line${alt ? ` ${id}-alt` : ''} ${id}-address`}
          onClick={press}
        >
          {localize('com_ui_remote_image_load')}
        </button>
      </span>
      {/* The writer's words, on a line of their own and quoted: they are not the head's about the site. */}
      {alt ? (
        <span id={`${id}-alt`} className="max-w-full [overflow-wrap:anywhere]">
          {`“${alt}”`}
        </span>
      ) : null}
      <Address id={`${id}-address`} href={address.href} />
    </span>
  );
}

export default function SafeImage({
  src,
  alt,
  boxClassName,
  heldClassName,
  own = false,
  ...props
}: SafeImageProps): ReactNode {
  const trusted = useContext(AdminImagesContext);
  const address = own || trusted ? null : remoteImageAddress(src);
  const [pressed, press] = usePressed(address?.href ?? '');
  /** The button that was pressed is gone once the picture is there: the focus goes to the picture. */
  const focusNext = useRef(false);

  if (address != null && !pressed) {
    return (
      <Held
        address={address}
        alt={alt}
        className={heldClassName}
        onLoad={() => {
          focusNext.current = true;
          press();
        }}
      />
    );
  }

  const picture = (
    <img
      /* Before `src`: the policy applies to the request that setting `src` starts. */
      referrerPolicy={address == null ? undefined : 'no-referrer'}
      {...props}
      src={src}
      alt={alt}
      tabIndex={focusNext.current ? -1 : undefined}
      ref={(node) => {
        if (node != null && focusNext.current) {
          node.focus();
        }
      }}
    />
  );
  return boxClassName == null ? (
    picture
  ) : (
    <span className={cn('block', boxClassName)}>{picture}</span>
  );
}
