'use strict';

/** @type {import('sequelize-cli').Migration} */
module.exports = {
  async up(queryInterface, Sequelize) {
    const experiments = await queryInterface.describeTable('experiments');
    if (!experiments.selfReportCredited) {
      // Existing rows are already covered by the historical bootstrap
      // (npm run bootstrap:country-matrix), so live crediting must skip them.
      // A NOT NULL column added with DEFAULT 1 backfills every existing row
      // in the same ALTER, so a partially failed run can't leave rows unmarked.
      await queryInterface.addColumn('experiments', 'selfReportCredited', {
        type: Sequelize.BOOLEAN,
        allowNull: false,
        defaultValue: true,
      });
    }

    // New rows must start uncredited. Safe to run on every attempt.
    await queryInterface.changeColumn('experiments', 'selfReportCredited', {
      type: Sequelize.BOOLEAN,
      allowNull: false,
      defaultValue: false,
    });

    // Crediting looks up a session's demographics on every survey completion.
    const indexes = await queryInterface.showIndex('individuals');
    const sessionIndex = 'individuals_session_id_information_type';
    if (!indexes.some((index) => index.name === sessionIndex)) {
      await queryInterface.addIndex(
        'individuals',
        ['sessionId', 'informationType'],
        { name: sessionIndex },
      );
    }
  },

  async down(queryInterface) {
    await queryInterface.removeIndex(
      'individuals',
      'individuals_session_id_information_type',
    );
    await queryInterface.removeColumn('experiments', 'selfReportCredited');
  },
};
