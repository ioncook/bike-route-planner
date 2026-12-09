const fs = require('fs');
const path = require('path');

const srcDir = __dirname;
const destDir = path.join(__dirname, 'www');

// Clean and recreate www directory
if (fs.existsSync(destDir)) {
    fs.rmSync(destDir, { recursive: true, force: true });
}
fs.mkdirSync(destDir, { recursive: true });

function copyRecursiveSync(src, dest) {
    const exists = fs.existsSync(src);
    const stats = exists && fs.statSync(src);
    const isDirectory = exists && stats.isDirectory();
    if (isDirectory) {
        fs.mkdirSync(dest, { recursive: true });
        fs.readdirSync(src).forEach(childItemName => {
            copyRecursiveSync(path.join(src, childItemName), path.join(dest, childItemName));
        });
    } else {
        fs.copyFileSync(src, dest);
    }
}

// Files and folders to bundle into www
const itemsToCopy = [
    'style.css',
    'script.js',
    'theme-helper.js',
    'elevation-worker.js',
    'favicon.png',
    'logo.png',
    'vendor',
    'grade'
];

itemsToCopy.forEach(item => {
    const srcPath = path.join(srcDir, item);
    const destPath = path.join(destDir, item);
    if (fs.existsSync(srcPath)) {
        copyRecursiveSync(srcPath, destPath);
    }
});

// Process index.html: replace CDN links with local vendor links
let htmlContent = fs.readFileSync(path.join(srcDir, 'index.html'), 'utf8');

// Replace MapLibre CSS CDN with local vendor CSS
htmlContent = htmlContent.replace(
    /<link\s+rel="stylesheet"\s+href="https:\/\/unpkg\.com\/maplibre-gl@[^"]+\/dist\/maplibre-gl\.css"\s*\/?>/i,
    '<link rel="stylesheet" href="vendor/maplibre/maplibre-gl.css">'
);

// Replace Chart.js CDN with local vendor JS
htmlContent = htmlContent.replace(
    /<script\s+src="https:\/\/cdn\.jsdelivr\.net\/npm\/chart\.js"><\/script>/i,
    '<script src="vendor/chartjs/chart.umd.js"></script>'
);

// Replace MapLibre JS CDN with local vendor JS
htmlContent = htmlContent.replace(
    /<script\s+src="https:\/\/unpkg\.com\/maplibre-gl@[^"]+\/dist\/maplibre-gl\.js"><\/script>/i,
    '<script src="vendor/maplibre/maplibre-gl.js"></script>'
);

// Capacitor WebViewLocalServer falls back to root index.html for extensionless/directory URLs;
// rewrite directory nav to explicit index.html ONLY in the Android www/ bundle.
htmlContent = htmlContent.replace(
    /window\.location\.href='grade\/?'/g,
    "window.location.href='grade/index.html'"
);

fs.writeFileSync(path.join(destDir, 'index.html'), htmlContent, 'utf8');

// Process grade/index.html: replace CDN links with local vendor links
const gradeHtmlPath = path.join(destDir, 'grade', 'index.html');
if (fs.existsSync(gradeHtmlPath)) {
    let gradeHtml = fs.readFileSync(gradeHtmlPath, 'utf8');
    gradeHtml = gradeHtml.replace(
        /<link\s+rel="stylesheet"\s+href="https:\/\/unpkg\.com\/maplibre-gl@[^"]+\/dist\/maplibre-gl\.css"\s*\/?>/i,
        '<link rel="stylesheet" href="../vendor/maplibre/maplibre-gl.css">'
    );
    gradeHtml = gradeHtml.replace(
        /<script\s+src="https:\/\/unpkg\.com\/maplibre-gl@[^"]+\/dist\/maplibre-gl\.js"><\/script>/i,
        '<script src="../vendor/maplibre/maplibre-gl.js"></script>'
    );
    gradeHtml = gradeHtml.replace(/href="\.\.\/?"/g, 'href="../index.html"');
    fs.writeFileSync(gradeHtmlPath, gradeHtml, 'utf8');
}

console.log('Successfully prepared and bundled www/ for Capacitor Android!');
