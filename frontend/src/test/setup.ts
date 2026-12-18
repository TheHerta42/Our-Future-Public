import '@testing-library/jest-dom/vitest';
import { configure } from '@testing-library/react';

// A native Hub round trip plus a full timeline refresh can exceed one second on Windows.
configure({ asyncUtilTimeout: 4000 });
