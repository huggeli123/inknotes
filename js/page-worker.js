// Makes pages' pictures away from the page, for page-files.js.
import { makePageFiles } from './page-files.js';

onmessage = async ({ data: { id, job } }) => {
  try {
    postMessage({ id, files: await makePageFiles(job) });
  } catch (err) {
    postMessage({ id, error: String(err) });
  }
};
