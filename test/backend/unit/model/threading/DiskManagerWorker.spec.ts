import {DatabaseType} from '../../../../../src/common/config/Enums';
import {expect} from 'chai';
import * as path from 'node:path';
import * as fs from 'node:fs';
import {Config} from '../../../../../src/common/config/private/Config';
import {ProjectPath} from '../../../../../src/backend/ProjectPath';
import {Utils} from '../../../../../src/common/Utils';
import {DiskManager} from '../../../../../src/backend/model/fileaccess/DiskManager';
import {TestHelper} from '../../../../TestHelper';
import {MetadataLoader} from '../../../../../src/backend/model/fileaccess/MetadataLoader';
import {PhotoMetadata} from '../../../../../src/common/entities/PhotoDTO';

declare const before: any;
declare const afterEach: any;
declare const beforeEach: any;

describe('DiskMangerWorker', () => {
  before(TestHelper.resetConfig);
  before(() => {
    Config.Database.type = DatabaseType.sqlite;
    Config.Faces.enabled = true;
    Config.Faces.keywordsToPersons = true;
    Config.Extensions.enabled = false;
  });

  afterEach(() => {
    Config.Indexing.excludeFilenameList = [];
  });

  it('should parse metadata', async () => {
    Config.Media.folder = path.join(__dirname, '/../../../assets');
    ProjectPath.ImageFolder = path.join(__dirname, '/../../../assets');
    const dir = await DiskManager.scanDirectory('/');
    // should match the number of media (photo/video) files in the assets folder
    // TODO: make this test less flaky. Every time a new image is added to the folder, it fails.
    expect(dir.media.length).to.be.equals(18);
    const expected = require(path.join(__dirname, '/../../../assets/test image öüóőúéáű-.,.json'));
    const i = dir.media.findIndex(m => m.name === 'test image öüóőúéáű-.,.jpg');
    expect(Utils.clone(dir.media[i].name)).to.be.deep.equal('test image öüóőúéáű-.,.jpg');
    expect(Utils.clone(dir.media[i].metadata)).to.be.deep.equal(expected);
  });

  describe('excludeFilenameList', () => {
    it('excludeFile should return false when list is empty', () => {
      Config.Indexing.excludeFilenameList = [];
      expect(DiskManager.excludeFile('._photo.jpg')).to.be.false;
      expect(DiskManager.excludeFile('photo.jpg')).to.be.false;
    });

    it('excludeFile should exclude dot-files using glob pattern ".*"', () => {
      Config.Indexing.excludeFilenameList = ['.*'];
      expect(DiskManager.excludeFile('._photo.jpg')).to.be.true;
      expect(DiskManager.excludeFile('.hidden.jpg')).to.be.true;
      expect(DiskManager.excludeFile('photo.jpg')).to.be.false;
      expect(DiskManager.excludeFile('normal_video.mp4')).to.be.false;
    });

    it('excludeFile should exclude files by extension using glob pattern "*.rm"', () => {
      Config.Indexing.excludeFilenameList = ['*.rm'];
      expect(DiskManager.excludeFile('video.rm')).to.be.true;
      expect(DiskManager.excludeFile('VIDEO.RM')).to.be.false; // case-sensitive
      expect(DiskManager.excludeFile('video.mp4')).to.be.false;
      expect(DiskManager.excludeFile('video.rm.bak')).to.be.false;
    });

    it('excludeFile should support multiple glob patterns', () => {
      Config.Indexing.excludeFilenameList = ['.*', '*.rm'];
      expect(DiskManager.excludeFile('._photo.jpg')).to.be.true;
      expect(DiskManager.excludeFile('video.rm')).to.be.true;
      expect(DiskManager.excludeFile('photo.jpg')).to.be.false;
    });

    it('excludeFile should support "?" wildcard for single character', () => {
      Config.Indexing.excludeFilenameList = ['photo?.jpg'];
      expect(DiskManager.excludeFile('photo1.jpg')).to.be.true;
      expect(DiskManager.excludeFile('photoA.jpg')).to.be.true;
      expect(DiskManager.excludeFile('photo.jpg')).to.be.false;
      expect(DiskManager.excludeFile('photo12.jpg')).to.be.false;
    });

    it('scanDirectory should exclude files matching glob patterns in excludeFilenameList', async () => {
      Config.Media.folder = path.join(__dirname, '/../../../assets');
      ProjectPath.ImageFolder = path.join(__dirname, '/../../../assets');
      Config.Indexing.excludeFilenameList = ['.*'];
      const dir = await DiskManager.scanDirectory('/');
      // All files starting with '.' should be excluded
      const dotFiles = dir.media.filter(m => m.name.startsWith('.'));
      expect(dotFiles).to.have.length(0);
      // Non-dot files should still be present
      expect(dir.media.length).to.be.greaterThan(0);
    });

    it('scanDirectory should include all files when excludeFilenameList is empty', async () => {
      Config.Media.folder = path.join(__dirname, '/../../../assets');
      ProjectPath.ImageFolder = path.join(__dirname, '/../../../assets');
      Config.Indexing.excludeFilenameList = [];
      const dir = await DiskManager.scanDirectory('/');
      expect(dir.media.length).to.be.equals(18);
    });
  });

  describe('a file that is gone by the time it is read', () => {
    const dir = path.join(TestHelper.TMP_DIR, 'disk_manager_gone_file');

    afterEach(() => {
      fs.rmSync(dir, {recursive: true, force: true});
    });

    it('should be skipped, not fail the whole directory', async function () {
      fs.mkdirSync(dir, {recursive: true});
      fs.copyFileSync(path.join(__dirname, '/../../../assets/test_png.png'), path.join(dir, 'photo.png'));
      // readdir lists a dangling symlink, but stat fails on it, like on a file deleted during the scan
      try {
        fs.symlinkSync(path.join(dir, 'deleted.jpg'), path.join(dir, 'gone.jpg'));
      } catch {
        this.skip(); // creating symlinks needs extra rights on Windows
      }
      Config.Media.folder = dir;
      ProjectPath.ImageFolder = dir;

      const scanned = await DiskManager.scanDirectory('/');

      expect(scanned.media.map(m => m.name)).to.deep.equal(['photo.png']);
    });
  });

  describe('loading the metadata in parallel', () => {
    const dir = path.join(TestHelper.TMP_DIR, 'disk_manager_parallel');
    const savedLoadPhoto = MetadataLoader.loadPhotoMetadata;
    const savedLoadVideo = MetadataLoader.loadVideoMetadata;
    const savedMaxLoads = DiskManager.maxParallelMetadataLoads;
    let running = 0;
    let maxRunning = 0;
    const loaded: string[] = [];

    // the later a file is in the folder, the sooner its metadata loads
    const fakeLoad = async (fullPath: string): Promise<PhotoMetadata> => {
      loaded.push(path.basename(fullPath));
      running++;
      maxRunning = Math.max(maxRunning, running);
      const index = parseInt(path.basename(fullPath).slice(1), 10);
      await new Promise(resolve => setTimeout(resolve, 30 - index));
      running--;
      if (path.basename(fullPath).includes('broken')) {
        throw new Error('broken file');
      }
      return {size: {width: index, height: 1}, creationDate: index, fileSize: 1};
    };

    beforeEach(() => {
      fs.mkdirSync(dir, {recursive: true});
      running = 0;
      maxRunning = 0;
      loaded.length = 0;
      Config.Media.folder = dir;
      ProjectPath.ImageFolder = dir;
      MetadataLoader.loadPhotoMetadata = fakeLoad;
      MetadataLoader.loadVideoMetadata = fakeLoad as unknown as typeof MetadataLoader.loadVideoMetadata;
      DiskManager.maxParallelMetadataLoads = 4;
    });

    afterEach(() => {
      MetadataLoader.loadPhotoMetadata = savedLoadPhoto;
      MetadataLoader.loadVideoMetadata = savedLoadVideo;
      DiskManager.maxParallelMetadataLoads = savedMaxLoads;
      fs.rmSync(dir, {recursive: true, force: true});
    });

    const createFiles = (names: string[]): void => {
      for (const name of names) {
        fs.writeFileSync(path.join(dir, name), '');
      }
    };

    it('should keep the media in directory order and skip broken files', async () => {
      const names = [];
      for (let i = 10; i < 30; i++) {
        names.push('f' + i + (i % 7 === 3 ? '_broken' : '') + (i % 3 === 0 ? '.mp4' : '.jpg'));
      }
      createFiles(names);
      const expected = fs.readdirSync(dir).filter(n => !n.includes('broken'));

      const scanned = await DiskManager.scanDirectory('/');

      expect(scanned.media.map(m => m.name)).to.deep.equal(expected);
      expect(scanned.media.map(m => m.metadata.size.width))
        .to.deep.equal(expected.map(n => parseInt(n.slice(1), 10)));
      // f10_broken.jpg is the first photo (in a sorted listing), but it can't be loaded
      expect(scanned.cache!.cover!.name).to.equal(expected.find(n => n.endsWith('.jpg')));
    });

    it('should load the metadata at once, but not more files than the limit', async () => {
      createFiles(Array.from({length: 20}, (_, i) => 'f' + (10 + i) + '.mp4'));

      const scanned = await DiskManager.scanDirectory('/');

      expect(scanned.media.length).to.equal(20);
      expect(maxRunning).to.equal(4);
    });

    it('should only load the first photo that loads for the cover', async () => {
      createFiles(['f10.mp4', 'f11_broken.jpg', 'f12.jpg', 'f13.jpg', 'f14.jpg']);

      const scanned = await DiskManager.scanDirectory('/', {coverOnly: true});

      expect(loaded).to.deep.equal(['f11_broken.jpg', 'f12.jpg']);
      expect(scanned.media.map(m => m.name)).to.deep.equal(['f12.jpg']);
      expect(scanned.cache!.cover!.name).to.equal('f12.jpg');
    });
  });

  describe('excludeFolderList', () => {
    const savedExcludeFolderList = Config.Indexing.excludeFolderList;

    afterEach(() => {
      Config.Indexing.excludeFolderList = savedExcludeFolderList;
    });

    const callExcludeDir = (name: string): Promise<boolean> =>
      DiskManager.excludeDir({
        name,
        parentDirRelativeName: '.',
        parentDirAbsoluteName: path.join(__dirname, '/../../../assets')
      });

    it('excludeDir should match plain folder names exactly and case-sensitively', async () => {
      Config.Indexing.excludeFolderList = ['.dtrash'];
      expect(await callExcludeDir('.dtrash')).to.be.true;
      expect(await callExcludeDir('.DTrash')).to.be.false;
      expect(await callExcludeDir('.dtrash2')).to.be.false;
      expect(await callExcludeDir('photos')).to.be.false;
    });

    it('excludeDir should exclude folders using glob pattern "*"', async () => {
      Config.Indexing.excludeFolderList = ['temp*'];
      expect(await callExcludeDir('temp')).to.be.true;
      expect(await callExcludeDir('temp2024')).to.be.true;
      expect(await callExcludeDir('Temp2024')).to.be.false;
      expect(await callExcludeDir('photos')).to.be.false;
    });

    it('excludeDir should support "?" wildcard for single character', async () => {
      Config.Indexing.excludeFolderList = ['202?'];
      expect(await callExcludeDir('2020')).to.be.true;
      expect(await callExcludeDir('202')).to.be.false;
      expect(await callExcludeDir('20200')).to.be.false;
    });
  });
});
