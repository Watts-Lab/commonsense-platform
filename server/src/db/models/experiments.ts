import { DataTypes, Sequelize } from 'sequelize';

export default function defineExperiments(
  sequelize: Sequelize,
  dataTypes: typeof DataTypes,
) {
  return sequelize.define(
    'experiments',
    {
      sessionId: {
        type: dataTypes.STRING,
        allowNull: false,
      },
      experimentId: {
        type: dataTypes.STRING,
        allowNull: false,
      },
      experimentType: {
        type: dataTypes.STRING,
        allowNull: false,
      },
      experimentInfo: {
        type: dataTypes.JSON,
        allowNull: true,
      },
      statementList: {
        type: dataTypes.JSON,
        allowNull: true,
      },
      urlParams: {
        type: dataTypes.TEXT,
        allowNull: true,
        validate: {
          len: [0, 1000],
        },
      },
      finished: {
        type: dataTypes.BOOLEAN,
        allowNull: true,
        defaultValue: false,
      },
      // True once the stale-reservation sweep released this abandoned
      // country-sampling row's pendingCount (tc or geo; legacy label
      // 'besample-sampling' included). finished + staleSwept
      // means the participant finished after the sweep, so nothing was left to release.
      staleSwept: {
        type: dataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      },
      // True once this experiment's answers were counted toward the
      // participant's self-reported country in statementcountryratings.
      selfReportCredited: {
        type: dataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      },
    },
    {
      indexes: [
        { fields: ['experimentType'] },
        { fields: ['experimentId'] },
        { fields: ['sessionId', 'experimentType'] },
        { fields: ['finished'] },
        { fields: ['experimentType', 'finished', 'staleSwept', 'createdAt'] },
      ],
    },
  );
}
