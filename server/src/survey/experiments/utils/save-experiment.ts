import { Op } from 'sequelize';
import { experiments } from '../../../db/models';

export async function createExperiment(
  experimentData: Record<string, unknown>,
) {
  const newExperiment = await experiments.create(experimentData);
  return newExperiment;
}

// Marks the experiment finished. Resolves true only for the one call that
// actually flips it: a repeated /save (retry, double submit, replayed request)
// gets false, so per-completion side effects run exactly once.
export async function finishExperiment(experimentId: number): Promise<boolean> {
  const [affected] = await experiments.update(
    { finished: true },
    { where: { id: experimentId, finished: { [Op.or]: [false, null] } } },
  );
  return affected > 0;
}
