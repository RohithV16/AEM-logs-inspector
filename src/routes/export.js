/* === Imports === */
const express = require('express');
const { exportToCSV, exportToJSON, generatePDFSummary } = require('../exporter');
const { collectBatchAnalysisEvents, buildBatchFiltersFromBody } = require('../services/multiErrorAnalysisService');
const { checkAlerts } = require('../alerts');
const { sanitizeErrorMessage } = require('../utils/files');

/**
 * Creates the export router with endpoints for exporting data and checking alerts
 * @returns {express.Router} Express router with export endpoints
 */
function createExportRouter() {
  const router = express.Router();

  async function resolveExportResults(body) {
    if (body && body.mode === 'batch' && body.input) {
      /* The export used to spell out the filter vocabulary key by key while
         every other batch endpoint built it with buildBatchFiltersFromBody().
         Each key that was missing from that list — minTime/maxTime, hourOfDay,
         clientIp, farm, filterAction — was silently dropped, so the CSV/JSON
         contained rows the table and /api/raw-events/batch had filtered out.
         Normalising the request the same way here keeps the export in step by
         construction instead of one forgotten alias at a time. */
      return collectBatchAnalysisEvents(
        body.input,
        buildBatchFiltersFromBody(body),
        { includeStackTrace: true }
      );
    }

    return body.results || body.events || [];
  }

  /* === POST /api/alerts/check === */
  /* Evaluate log summary against configured thresholds to trigger alerts */
  router.post('/alerts/check', (req, res) => {
    try {
      const { summary, results, thresholds } = req.body;
      /* Compare current log statistics against threshold values */
      const alerts = checkAlerts(summary, results, thresholds);
      res.json({ success: true, alerts });
    } catch (error) {
      res.json({ success: false, error: sanitizeErrorMessage(error.message) });
    }
  });

  /* === POST /api/export/csv === */
  /* Export grouped error results to CSV for external analysis */
  router.post('/export/csv', async (req, res) => {
    try {
      const results = await resolveExportResults(req.body);
      const csv = exportToCSV(results);
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename=aem-log-errors.csv');
      res.send(csv);
    } catch (error) {
      res.json({ success: false, error: sanitizeErrorMessage(error.message) });
    }
  });

  /* === POST /api/export/json === */
  /* Export grouped error results to JSON for programmatic use */
  router.post('/export/json', async (req, res) => {
    try {
      const results = await resolveExportResults(req.body);
      const json = exportToJSON(results);
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', 'attachment; filename=aem-log-errors.json');
      res.send(json);
    } catch (error) {
      res.json({ success: false, error: sanitizeErrorMessage(error.message) });
    }
  });

  /* === POST /api/export/pdf === */
  /* Generate PDF summary report with key statistics */
  router.post('/export/pdf', async (req, res) => {
    try {
      const { summary } = req.body;
      const results = await resolveExportResults(req.body);
      /* Generate plain text summary, then render to PDF using jsPDF */
      const text = generatePDFSummary(summary, results);
      const { jsPDF } = require('jspdf');
      const doc = new jsPDF();
      /* Render each line at 5-unit vertical intervals */
      const lines = text.split('\n');
      lines.forEach((line, i) => doc.text(line, 10, 10 + i * 5));
      const pdfBuffer = Buffer.from(doc.output('arraybuffer'));
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'attachment; filename=aem-log-summary.pdf');
      res.send(pdfBuffer);
    } catch (error) {
      /* Generic error message - PDF generation failures are often environment-related */
      res.json({ success: false, error: 'Failed to generate PDF' });
    }
  });

  return router;
}

/* === Module Exports === */
module.exports = createExportRouter;
