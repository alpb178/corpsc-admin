import Link from 'next/link';
import { notFound } from 'next/navigation';
import { api, ApiError } from '@/lib/api';
import { requireRole } from '@/lib/dal';
import { ErrorPanel } from '@/components/ErrorPanel';
import { ExclusionRuleForm } from './ExclusionRuleForm';
import { draftFromQuery, type Query } from './query';
import { RuleList } from './RuleList';
import type { AdminProject, ExclusionRuleList } from '@/lib/types';

/**
 * The visits a site doesn't count.
 *
 * Admins only: a rule changes every figure of the site, back as far as the raw
 * events go. Checked here and in every action, not only in the settings layout.
 */
export default async function ExclusionsPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Query>;
}) {
  await requireRole('ADMIN');
  const { slug } = await params;
  const initial = draftFromQuery(await searchParams);

  let project: AdminProject;
  let list: ExclusionRuleList;
  try {
    [project, list] = await Promise.all([
      api<AdminProject>(`/projects/${encodeURIComponent(slug)}`),
      api<ExclusionRuleList>(`/projects/${encodeURIComponent(slug)}/exclusion-rules`),
    ]);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) notFound();
    return (
      <ErrorPanel
        title="No se pudieron cargar las reglas"
        message={error instanceof ApiError ? error.message : 'Error inesperado.'}
      />
    );
  }

  return (
    <div className="space-y-3">
      <div>
        <Link href="/settings/projects" className="text-[12px] text-fg-muted hover:text-fg">
          ← Proyectos
        </Link>
        <h2 className="mt-1 text-[16px] font-semibold text-fg">Tráfico excluido · {project.name}</h2>
        <p className="mt-1 max-w-[80ch] text-[13px] text-fg-muted">
          Visitas que este sitio no cuenta: la comprobación diaria de una tienda, un monitor desde un centro de
          datos… Una regla no borra nada. Al guardarla, cambiarla o borrarla se recalculan los días de los que aún
          quedan eventos (90 días); los anteriores se quedan como estaban.
        </p>
      </div>

      {list.receivesEvents ? (
        <>
          <RuleList slug={slug} rules={list.rules} />
          <ExclusionRuleForm slug={slug} initial={initial} />
        </>
      ) : (
        <p className="card px-4 py-3 text-[13px] text-fg-muted">
          {project.name} envía sus agregados ya calculados, no visitas sueltas: no hay visitas que una regla pueda
          juzgar. Si hace falta excluir tráfico, tiene que hacerlo el propio proyecto al calcular su resumen.
        </p>
      )}
    </div>
  );
}
