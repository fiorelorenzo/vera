/** TENANT-ONLY. One component of a surface by its id, drawn with the renderer of its catalog entry. */
import type { CSSProperties, ReactNode } from 'react';
import { childRefs, resolveText, resolveValue } from 'librechat-data-provider';
import type { SurfaceState } from 'librechat-data-provider';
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

/** The words a component shows, which is what a button that holds it is called by. */
export function visibleText(
  surface: SurfaceState,
  id: string,
  data: unknown,
  scope: string,
): string {
  const component = surface.components.get(id);
  if (component?.component === 'Text') {
    return resolveText(component.text, data, scope);
  }
  if (component?.children === undefined) {
    return '';
  }
  return childRefs(component.children, data, scope)
    .map((child) => visibleText(surface, child.id, data, child.scope))
    .filter(Boolean)
    .join(' ');
}

export function Children({ of, scope }: { of: unknown; scope: string }): ReactNode {
  const { data } = useSurface();
  return childRefs(of, data, scope).map((child) => (
    <Node key={child.key} id={child.id} scope={child.scope} />
  ));
}
