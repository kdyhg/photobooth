import {readdir,mkdir,copyFile} from 'node:fs/promises';
import path from 'node:path';

// Only named synthetic-camera screenshots from Chromium are published as evidence.
async function walk(directory){
  const files=[];for(const entry of await readdir(directory,{withFileTypes:true})){
    const name=path.join(directory,entry.name);if(entry.isDirectory())files.push(...await walk(name));else files.push(name);
  }return files;
}
const files=(await walk('test-results')).filter(file=>file.includes(`-chromium${path.sep}`));
const screenshots={
  '01-welcome-3d.png':'welcome.png','five-layouts.png':'wizard-layout.png',
  '03-frame-selection.png':'wizard-frame.png','04-message-position.png':'wizard-message.png',
  '05-camera-intro.png':'camera-intro.png','06-camera-countdown.png':'camera.png',
  '07-processing.png':'processing.png','07-result-qr.png':'result.png',
  'compact-result-warning.png':'result-warning.png','live-filters.png':'live-filters.png',
  'six-filter-controls.png':'live-filters-compact.png','capture-freeze-fill-light.png':'capture-fill-light.png',
  'six-shot-selection.png':'select-six.png','postcard-result.png':'postcard-result.png',
  'postcard-caption.png':'postcard-message.png','test-mode-result.png':'test-mode-result.png',
  'frame-blob-settings.png':'custom-frame-settings.png','story-pickup.png':'mobile-story.png',
  'guide-strip.png':'frame-guide.png','guide-zigzag.png':'frame-guide-zigzag.png',
  'guide-poster.png':'frame-guide-poster.png','guide-postcard.png':'frame-guide-postcard.png'
};
await mkdir('docs/evidence',{recursive:true});let count=0;
for(const [source,target] of Object.entries(screenshots)){
  const file=files.find(file=>path.basename(file)===source);if(file){await copyFile(file,path.join('docs/evidence',target));count++;}
}
console.log(`Refreshed ${count}/${Object.keys(screenshots).length} screenshots from the current test run (partial retry runs update only their evidence).`);
