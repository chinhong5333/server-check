const results=[],errors=[];
page.on('pageerror',error=>errors.push(error.message));
for(const width of [1440,768,375,320]) {
  await page.setViewportSize({width,height:1000});await page.goto(fixture.preview_url);
  await page.getByRole('region',{name:'Sort Projects'}).waitFor();await page.evaluate(()=>document.fonts.ready);
  const cards=page.locator('.project-card-grid--sorting > li');
  const first=await cards.nth(0).boundingBox(),second=await cards.nth(1).boundingBox();
  const start={x:first.x+first.width/2,y:first.y+30},target={x:second.x+second.width/2,y:second.y+30};
  await page.mouse.move(start.x,start.y);await page.mouse.down();
  await page.mouse.move(start.x+12,start.y+12,{steps:4});
  await page.mouse.move(target.x,target.y,{steps:12});await page.mouse.move(target.x+2,target.y+2);
  await page.locator('.project-sort-drag-preview').waitFor();
  const drag=await page.evaluate(({start,target,first})=>{
    const ghost=document.querySelector('.project-sort-drag-preview'),r=ghost.getBoundingClientRect();
    const original=document.querySelector('.project-card-sortable--dragging');
    return {count:document.querySelectorAll('.project-sort-drag-preview').length,
      pointerErrorX:Math.abs(r.left-(target.x+2-(start.x-first.x))),pointerErrorY:Math.abs(r.top-(target.y+2-(start.y-first.y))),
      ghostWidth:r.width,sourceWidth:first.width,inert:ghost.inert,hidden:ghost.getAttribute('aria-hidden'),
      animation:getComputedStyle(ghost.firstElementChild).animationName,
      sourceOpacity:getComputedStyle(document.querySelector('.project-card-sortable--dragging')).opacity,
      targetCount:document.querySelectorAll('.project-card-sortable--over').length,
      sectionHeightDifference:Math.max(...['.project-card__header','.project-card__body','.project-card__actions'].map(selector=>Math.abs(original.querySelector(selector).offsetHeight-ghost.querySelector(selector).offsetHeight))),
      duplicateIds:[...document.querySelectorAll('[id]')].map(el=>el.id).filter((id,index,ids)=>ids.indexOf(id)!==index)};
  },{start,target,first});
  await page.screenshot({path:`output/playwright/project-drag-${width}.png`,fullPage:false});
  await page.mouse.up();await page.waitForFunction(()=>!document.querySelector('.project-sort-drag-preview'));
  const order=await cards.locator('h3').allTextContents();
  if(order[0]!==fixture.projects[1].name)throw new Error(`Drop did not reorder at ${width}`);
  results.push({width,drag,order,overflow:await page.evaluate(()=>Math.max(0,document.documentElement.scrollWidth-innerWidth))});
}
await page.setViewportSize({width:1440,height:1000});await page.goto(fixture.preview_url);await page.getByRole('region',{name:'Sort Projects'}).waitFor();
const source=await page.locator('.project-card-grid--sorting > li').first().boundingBox();
await page.mouse.move(source.x+60,source.y+30);await page.mouse.down();await page.mouse.move(source.x+120,source.y+80,{steps:8});
await page.locator('.project-sort-drag-preview').waitFor();await page.keyboard.press('Escape');await page.mouse.up();
await page.waitForFunction(()=>!document.querySelector('.project-sort-drag-preview'));
const cancelledOrder=await page.locator('.project-card-grid--sorting h3').allTextContents();
await page.emulateMedia({reducedMotion:'reduce'});await page.goto(fixture.preview_url);await page.getByRole('region',{name:'Sort Projects'}).waitFor();
const reducedSource=await page.locator('.project-card-grid--sorting > li').first().boundingBox();
await page.mouse.move(reducedSource.x+60,reducedSource.y+30);await page.mouse.down();await page.mouse.move(reducedSource.x+130,reducedSource.y+100,{steps:8});
await page.locator('.project-sort-drag-preview').waitFor();
const reduced=await page.locator('.project-sort-drag-preview > .project-card').evaluate(el=>({animation:getComputedStyle(el).animationName,transform:getComputedStyle(el).transform}));
await page.keyboard.press('Escape');await page.mouse.up();
await page.getByRole('button',{name:`Move ${fixture.projects[1].name} Earlier`}).focus();await page.keyboard.press('Enter');
await page.getByRole('button',{name:'Save Order',exact:true}).click();await page.getByRole('alert').waitFor();
const saveError=await page.getByRole('alert').textContent();
await page.getByRole('button',{name:'Cancel',exact:true}).click();
const cleanup=await page.locator('.project-sort-drag-preview').count();
await page.emulateMedia({reducedMotion:'no-preference'});
return {results,cancelledOrder,reduced,saveError,cleanup,errors};
