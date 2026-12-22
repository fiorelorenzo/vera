/** TENANT-ONLY. One component of a surface by its id, drawn with the renderer of its catalog entry. */
import type { CSSProperties, ReactNode } from 'react';
import { childRefs, resolveValue } from 'librechat-data-provider';
import { InertContext, useSurface } from './context';
import { SURFACE_RENDERERS } from './renderers';

export function Node({ id, scope }: { id: string; scope: string }): ReactNode {
  const { surface, data } = useSurface();
  const component = surface.components.get(id);
  if (component == null) {
    return null;
  }
  const Render = SURFACE_RENDERERS[component.component];
  const accessibility = component['@accessibility'] as { hidden?: unknown } | undefined;
  const hidden = resolveValue(accessibility?.hidden, data, scope) === true;
  const own = <Render component={component} scope={scope} />;
  const drawn = hidden ? <InertContext.Provider value={true}>{own}</InertContext.Provider> : own;
  const weight = typeof component.weight === 'number' && component.weight > 0;
  if (!hidden && !weight) {
    return drawn;
  }
  const style = weight ? ({ '--surface-weight': component.weight } as CSSProperties) : undefined;
  return (
    <div
      aria-hidden={hidden || undefined}
      style={style}
      className={weight ? 'min-w-0 grow-[var(--surface-weight)] basis-0' : undefined}
    >
      {drawn}
    </div>
  );
}

export function Children({ of, scope }: { of: unknown; scope: string }): ReactNode {
  const { data } = useSurface();
  return childRefs(of, data, scope).map((child) => (
    <Node key={child.key} id={child.id} scope={child.scope} />
  ));
}
